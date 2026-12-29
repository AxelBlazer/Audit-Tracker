// public/js/app.js
// Vanilla-JS single page app for the dashboard shell. No build step -
// this file is loaded directly by dashboard.html.

let CURRENT_USER = null;
let BANKS_CACHE = [];
let APP_TIME_ZONE = 'Asia/Kolkata';

// Financial year runs April -> March (e.g. "2025-26" = 1 Apr 2025 to
// 31 Mar 2026). Fixed range for now: F.Y. 2025-26 through F.Y. 2035-36.
// Used for every FY dropdown/filter in the app.
const FY_START_YEAR = 2025;
const FY_END_YEAR = 2035;
function getFinancialYears() {
  const years = [];
  for (let i = FY_END_YEAR; i >= FY_START_YEAR; i--) {
    years.push(`${i}-${String((i + 1) % 100).padStart(2, '0')}`);
  }
  return years;
}
function fyOptionsHtml(selected, includeAllOption) {
  const all = includeAllOption ? `<option value="">All financial years</option>` : '';
  return all + getFinancialYears().map(y => `<option value="${esc(y)}" ${y === selected ? 'selected' : ''}>F.Y. ${esc(y)}</option>`).join('');
}

const content = document.getElementById('content');
const pageTitle = document.getElementById('pageTitle');
const modalRoot = document.getElementById('modalRoot');
const toastStack = document.getElementById('toastStack');

/* ---------------- theme (dark / light) ---------------- */

function applyTheme(theme, animate) {
  const root = document.documentElement;
  if (animate) {
    root.classList.add('theme-switching');
    setTimeout(() => root.classList.remove('theme-switching'), 350);
  }
  if (theme === 'dark') root.setAttribute('data-theme', 'dark');
  else root.removeAttribute('data-theme');
  try { localStorage.setItem('audit-tracker-theme', theme); } catch (e) { /* ignore */ }
  updateThemeLabel();
}

// Keeps the sidebar's toggle caption in sync with whichever theme is
// actually active, rather than a fixed "Dark mode" label - reads
// straight from the <html> attribute so it's always correct even right
// after the FOUC-prevention script in <head> set it before this ran.
function updateThemeLabel() {
  const label = document.getElementById('themeLabel');
  if (!label) return;
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  label.textContent = isDark ? 'Dark theme' : 'Light theme';
}

function initThemeToggle() {
  const btns = document.querySelectorAll('#themeToggle, #themeToggleTop');
  if (!btns.length) return;
  updateThemeLabel();
  btns.forEach(btn => btn.addEventListener('click', () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    applyTheme(isDark ? 'light' : 'dark', true);
  }));
}

/* ---------------- remember last position (per tab & user) ----------------
   The current route, list filters, page numbers and sort states are saved
   as the user navigates. sessionStorage (not localStorage) is used on
   purpose: it survives the logout -> login navigation in the SAME tab,
   but separate tabs no longer overwrite each other's "last position" -
   a report-data tab re-rendering used to clobber the dashboard tab's
   saved hash, so every re-login landed on report data. */

let LAST_STATE = { hash: null, filters: {}, pages: {}, sorts: {} };

function loadLastState() {
  try {
    const raw = sessionStorage.getItem(`audit-tracker-last-${CURRENT_USER.id}`);
    if (raw) {
      const parsed = JSON.parse(raw) || {};
      LAST_STATE = {
        hash: parsed.hash || null,
        filters: parsed.filters || {},
        pages: parsed.pages || {},
        sorts: parsed.sorts || {}
      };
    }
  } catch (e) { /* ignore */ }
}

function saveLastState() {
  try {
    sessionStorage.setItem(`audit-tracker-last-${CURRENT_USER.id}`, JSON.stringify(LAST_STATE));
  } catch (e) { /* ignore */ }
}

// The live view is kept in memory + history.state; the address bar always
// shows the clean /app path (no .html filename, no #hash).
let currentHash = '#dashboard';

// Snapshot the view currently on screen before any logout navigation.
function saveCurrentPosition() {
  if (!CURRENT_USER || !CURRENT_USER.id) return;
  LAST_STATE.hash = currentHash;
  saveLastState();
}

// Navigate inside the SPA without changing the visible URL. pushState keeps
// browser Back/Forward working (each entry carries the view hash in state).
function navigate(hash) {
  const target = ROUTES[hash] ? hash : '#dashboard';
  currentHash = target;
  LAST_STATE.hash = target;
  saveLastState();
  history.pushState({ hash: target }, '', '/app');
  router();
}

// Filter/search inputs per list, by the key used in LAST_STATE.
const LIST_INPUT_IDS = {
  bank: { q: 'bankSearch', status: 'bankStatusFilter', fy: 'bankFyFilter' },
  report: { q: 'reportSearch', status: 'reportStatusFilter', fy: 'reportFyFilter', bank: 'reportBankFilter' },
  po: { q: 'poSearch', status: 'poStatusFilter', fy: 'poFyFilter' }
};

// Called from the list render functions after every re-render, so page
// numbers, sort directions and filter values are always up to date.
function rememberListState(key, pageState, sortState) {
  const ids = LIST_INPUT_IDS[key] || {};
  const f = {};
  Object.keys(ids).forEach(k => {
    const el = document.getElementById(ids[k]);
    if (el) f[k] = el.value;
  });
  LAST_STATE.filters[key] = f;
  if (pageState) LAST_STATE.pages[key] = pageState.page;
  if (sortState) LAST_STATE.sorts[key] = { key: sortState.key, dir: sortState.dir };
  saveLastState();
}

// Pushes the saved filter values back into the view's inputs before the
// first fetch, so the list opens exactly as the user left it.
function applySavedFilters(key) {
  const f = LAST_STATE.filters[key];
  if (!f) return;
  const ids = LIST_INPUT_IDS[key] || {};
  Object.keys(ids).forEach(k => {
    const el = document.getElementById(ids[k]);
    if (el && f[k] !== undefined && f[k] !== null) el.value = f[k];
  });
}

/* ---------------- bootstrap ---------------- */

async function init() {
  try {
    const { user, timeZone } = await api.get('/api/auth/me');
    CURRENT_USER = user;
    APP_TIME_ZONE = timeZone || APP_TIME_ZONE;
  } catch (e) {
    window.location.href = '/login';
    return;
  }

  document.getElementById('appShell').style.display = 'grid';
  document.getElementById('whoName').textContent = CURRENT_USER.full_name;
  document.getElementById('whoRole').textContent = CURRENT_USER.role === 'master' ? 'master' : (CURRENT_USER.roles || [CURRENT_USER.role]).join(', ');
  loadLastState();
  document.getElementById('logoutBtn').addEventListener('click', logout);
  document.getElementById('changePasswordBtn').addEventListener('click', openChangePasswordModal);
  document.getElementById('twofaBtn').addEventListener('click', open2faModal);
  document.getElementById('brandHomeBtn').addEventListener('click', () => navigate('#dashboard'));
  // Mobile/tablet: hamburger opens the sidebar as an off-canvas drawer;
  // tapping the dimmed backdrop, any nav item, or a footer action closes it.
  document.getElementById('menuBtn').addEventListener('click', () => {
    document.body.classList.toggle('sidebar-open');
  });
  document.getElementById('navBackdrop').addEventListener('click', () => {
    document.body.classList.remove('sidebar-open');
  });
  document.querySelector('.sidebar').addEventListener('click', (e) => {
    if (e.target.closest('.nav-item, .logout-btn, .brand')) {
      document.body.classList.remove('sidebar-open');
    }
  });
  initThemeToggle();

  renderSidebar();
  setupIdleLogout();

  // Session heartbeat: the server's 5-minute idle TTL is rolling (refreshed
  // on each request), so a user working only inside the UI - typing, scrolling,
  // reading - makes no requests and lets the server session silently die while
  // the client-side idle timer (user events) still considers them active. A
  // dead session also results from a server restart (sessions live in memory).
  // Ping /api/auth/me every minute; on 401 go straight to the login page with
  // an "expired" notice instead of waiting for the next click to hit a raw
  // JSON error.
  setInterval(async () => {
    try {
      const res = await fetch('/api/auth/me');
      if (res.status === 401) {
        saveCurrentPosition();
        window.location.href = '/login?expired=1';
      }
    } catch (e) { /* network hiccup - retry on the next tick */ }
  }, 60 * 1000);

  // Direct-download links (<a href="/api/...">: the two Excel exports and
  // attachment downloads) would navigate the browser and land on a raw
  // "Not logged in." JSON page when the session has timed out. Intercept
  // the click, fetch the file as a blob, and on an expired session send
  // the user to the login page instead.
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="/api/"]');
    if (!a) return;
    e.preventDefault();
    downloadViaFetch(a.getAttribute('href'));
  });

  tickClock();
  setInterval(tickClock, 1000 * 30);

  // Restore the view from history.state (Back/Forward) or from the saved
  // per-tab position, and keep the address bar at the clean /app URL.
  const fromHistory = history.state && history.state.hash;
  const savedHash = LAST_STATE.hash;
  currentHash = fromHistory && ROUTES[fromHistory]
    ? fromHistory
    : (savedHash && ROUTES[savedHash] ? savedHash : '#dashboard');
  history.replaceState({ hash: currentHash }, '', '/app');
  window.addEventListener('popstate', (e) => {
    currentHash = (e.state && e.state.hash && ROUTES[e.state.hash]) ? e.state.hash : '#dashboard';
    LAST_STATE.hash = currentHash;
    saveLastState();
    router();
  });
  router();
}

function tickClock() {
  const now = new Date();
  document.getElementById('clockNow').textContent = now.toLocaleString(undefined, {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZone: APP_TIME_ZONE
  });
}

async function logout() {
  saveCurrentPosition();
  // The session may already be gone server-side (idle timeout) - that is
  // still a successful logout from the user's point of view.
  try { await api.post('/api/auth/logout'); } catch (e) { /* already expired */ }
  window.location.href = '/login';
}

/* ---------------- idle auto-logout (5 minutes) ----------------
   Mirrors the server session (server.js): after 5 minutes without any
   mouse/keyboard/touch activity the user is logged out. 1 minute before
   that, a warning modal counts down - any activity (or clicking "Stay
   logged in") resets the full 5 minutes. */

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const IDLE_WARN_MS = 60 * 1000;
let idleWarnTimer = null;
let idleLogoutTimer = null;
let idleCountdownTimer = null;
let idleWarnOpen = false;
let idleDeadline = 0;

function setupIdleLogout() {
  const events = ['mousemove', 'mousedown', 'keydown', 'click', 'scroll', 'touchstart', 'wheel'];
  const onActivity = () => {
    if (idleWarnOpen) return; // countdown modal is open - only its button resets
    scheduleIdleTimers();
  };
  events.forEach(ev => window.addEventListener(ev, onActivity, { passive: true }));
  scheduleIdleTimers();
}

function scheduleIdleTimers() {
  clearTimeout(idleWarnTimer);
  clearTimeout(idleLogoutTimer);
  clearInterval(idleCountdownTimer);
  idleDeadline = Date.now() + IDLE_TIMEOUT_MS;
  idleWarnTimer = setTimeout(showIdleWarning, IDLE_TIMEOUT_MS - IDLE_WARN_MS);
  idleLogoutTimer = setTimeout(() => { logout(); }, IDLE_TIMEOUT_MS);
}

function showIdleWarning() {
  if (idleWarnOpen) return;
  idleWarnOpen = true;
  const updateLabel = () => {
    const el = document.getElementById('idleCountdown');
    if (el) el.textContent = Math.max(0, Math.ceil((idleDeadline - Date.now()) / 1000));
  };
  openModal('You are about to be logged out', `
    <p>You have been inactive for 4 minutes. For security, you will be
       automatically logged out in <strong id="idleCountdown">60</strong> seconds.</p>
    <p class="small muted">Any activity will keep you signed in.</p>
  `, `
    <button class="btn btn-primary" id="idleStayBtn">Stay logged in</button>
  `);
  updateLabel();
  idleCountdownTimer = setInterval(updateLabel, 500);
  // Any real activity while the warning is up also dismisses it.
  const dismiss = () => {
    if (!idleWarnOpen) return;
    idleWarnOpen = false;
    clearInterval(idleCountdownTimer);
    closeModal();
    scheduleIdleTimers();
    window.removeEventListener('mousemove', dismiss);
    window.removeEventListener('keydown', dismiss);
  };
  document.getElementById('idleStayBtn').addEventListener('click', dismiss);
  window.addEventListener('mousemove', dismiss);
  window.addEventListener('keydown', dismiss);
}

function openChangePasswordModal() {
  openModal('Change password', `
    <form id="changePwForm">
      <div class="field"><label>Current password *</label><input type="password" name="current_password" required autocomplete="current-password" /></div>
      <div class="field"><label>New password *</label><input type="password" name="new_password" required minlength="10" maxlength="128" autocomplete="new-password" /><p class="small muted" style="margin-top:-8px;">Use 10-72 characters with uppercase, lowercase, a number and a special character.</p></div>
      <div class="field"><label>Confirm new password *</label><input type="password" name="confirm_password" required minlength="10" maxlength="128" /></div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">Update password</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('changePwForm');
    if (!form.reportValidity()) return;
    const payload = Object.fromEntries(new FormData(form).entries());
    if (payload.new_password !== payload.confirm_password) {
      toast('New password and confirmation do not match.', 'error');
      return;
    }
    try {
      await api.post('/api/auth/change-password', {
        current_password: payload.current_password,
        new_password: payload.new_password
      });
      toast('Password updated.', 'success');
      closeModal();
    } catch (e) { toast(e.message, 'error'); }
  });
}

/* ---------------- two-factor authentication (TOTP) ----------------
   Talks to /api/auth/2fa/*. Enrollment: server generates a secret, we
   render it as a QR code (vendored qrcode-generator, no CDN) plus the
   plain secret for manual entry; the user confirms a live code, then
   gets one-time recovery codes (shown once). Turning it off or issuing
   fresh recovery codes requires password + a current code.
   Master extras (see /api/auth/2fa/admin/*): view any user's secret as
   a backup, and reset a user's 2FA when they lose their device. */

// Renders an otpauth:// URI as an inline SVG QR (empty string on failure).
function totpQrSvg(uri) {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(uri);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  } catch (e) { return ''; }
}

// Shared block: QR + manual secret + copy button.
function qrAndSecretBlock(uri, secret) {
  const qrSvg = totpQrSvg(uri);
  return `
    <div style="display:flex; justify-content:center; margin:10px 0;">
      ${qrSvg
        ? `<div style="width:176px; height:176px; background:#fff; padding:8px; border-radius:6px;">${qrSvg}</div>`
        : '<span class="muted">QR unavailable - enter the secret manually below.</span>'}
    </div>
    <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px;">
      <code class="mono" style="flex:1; padding:8px 10px; border:1px solid var(--border); border-radius:6px; word-break:break-all;">${esc(secret)}</code>
      <button class="btn btn-ghost btn-sm" data-copy-secret="${esc(secret)}" type="button">Copy</button>
    </div>
  `;
}

function wireQrSecretCopyBtn() {
  const btn = document.querySelector('[data-copy-secret]');
  if (btn) btn.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(btn.dataset.copySecret); toast('Secret copied.', 'success'); }
    catch (e) { toast('Copy failed - select the text manually.', 'error'); }
  });
}

async function open2faModal() {
  let status;
  try { status = await api.get('/api/auth/2fa/status'); }
  catch (e) { toast(e.message, 'error'); return; }

  if (status.enabled) {
    openModal('Two-factor authentication', `
      <p style="margin-top:0;">2FA is <strong style="color:var(--success);">on</strong> for your account.
      Signing in requires your password plus a 6-digit code from your authenticator app.</p>
      <p class="small muted">If you lost your phone, use one of your recovery codes as the code below.
      Both actions below consume a code only if it is a recovery code.</p>
      <form id="twofaManageForm">
        <div class="field"><label>Current password *</label><input type="password" name="password" required autocomplete="current-password" /></div>
        <div class="field"><label>Authenticator or recovery code *</label><input type="text" name="code" required maxlength="11" autocomplete="one-time-code" /></div>
      </form>
    `, `
      <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
      <button class="btn btn-info" id="regenBtn">New recovery codes</button>
      <button class="btn btn-danger" id="disableBtn">Turn off 2FA</button>
    `);
    document.getElementById('cancelBtn').addEventListener('click', closeModal);
    const readForm = () => Object.fromEntries(new FormData(document.getElementById('twofaManageForm')).entries());
    document.getElementById('regenBtn').addEventListener('click', async () => {
      const form = document.getElementById('twofaManageForm');
      if (!form.reportValidity()) return;
      try {
        const { recovery_codes: recoveryCodes } = await api.post('/api/auth/2fa/recovery-codes', readForm());
        showRecoveryCodes(recoveryCodes);
        toast('New recovery codes generated. Old ones no longer work.', 'success');
      } catch (e) { toast(e.message, 'error'); }
    });
    document.getElementById('disableBtn').addEventListener('click', async () => {
      const form = document.getElementById('twofaManageForm');
      if (!form.reportValidity()) return;
      // Capture the payload before confirmAction() - opening the confirm
      // dialog replaces this modal's DOM, destroying the form element.
      const payload = readForm();
      confirmAction('Turn off 2FA?', 'Your account will no longer require authenticator codes at sign in. Continue?', async () => {
        try {
          await api.post('/api/auth/2fa/disable', payload);
          toast('Two-factor authentication turned off.', 'success');
          closeModal();
        } catch (e) { toast(e.message, 'error'); }
      });
    });
    return;
  }

  // Not enabled yet - start enrollment.
  openModal('Two-factor authentication', `
    <p style="margin-top:0;">Add a second step at sign in: a 6-digit code from an authenticator app
    (Google Authenticator, Microsoft Authenticator, Authy, etc.).</p>
    <button class="btn btn-primary btn-block" id="startSetupBtn">Set up 2FA</button>
  `, `<button class="btn btn-ghost" id="cancelBtn">Cancel</button>`);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('startSetupBtn').addEventListener('click', show2faSetup);
}

async function show2faSetup() {
  let setup;
  try { setup = await api.post('/api/auth/2fa/setup'); }
  catch (e) { toast(e.message, 'error'); return; }

  openModal('Set up 2FA', `
    <ol style="margin:0 0 14px; padding-left:18px; font-size:13.5px;">
      <li style="margin-bottom:10px;">Open your authenticator app and scan this QR code:
        ${qrAndSecretBlock(setup.uri, setup.secret)}
      </li>
      <li>Enter the current 6-digit code from the app to confirm:</li>
    </ol>
    <form id="twofaEnableForm">
      <div class="field"><label>6-digit code *</label><input type="text" name="code" required inputmode="numeric" maxlength="6" autocomplete="one-time-code" /></div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="enableBtn">Confirm &amp; enable</button>
  `);

  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  wireQrSecretCopyBtn();
  document.getElementById('enableBtn').addEventListener('click', async () => {
    const form = document.getElementById('twofaEnableForm');
    if (!form.reportValidity()) return;
    const code = Object.fromEntries(new FormData(form).entries()).code;
    try {
      const { recovery_codes: recoveryCodes } = await api.post('/api/auth/2fa/enable', { code });
      showRecoveryCodes(recoveryCodes);
    } catch (e) { toast(e.message, 'error'); }
  });
}

function showRecoveryCodes(codes) {
  openModal('Recovery codes', `
    <p style="margin-top:0;">Two-factor authentication is now <strong style="color:var(--success);">enabled</strong>.</p>
    <p style="margin-bottom:10px;">If you ever lose access to your authenticator app, sign in using one of these
    one-time codes instead. Each works once. They are the only copy - store them somewhere safe now.</p>
    <div id="recoveryCodeList" class="mono" style="display:grid; grid-template-columns:1fr 1fr; gap:6px; font-size:14px; padding:12px; border:1px solid var(--border); border-radius:6px; margin-bottom:12px;">
      ${codes.map(c => `<span>${esc(c)}</span>`).join('')}
    </div>
    <button class="btn btn-ghost btn-sm" id="copyCodesBtn" type="button">Copy all codes</button>
  `, `<button class="btn btn-primary" id="doneBtn">Done</button>`);
  document.getElementById('doneBtn').addEventListener('click', closeModal);
  document.getElementById('copyCodesBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(codes.join('\n')); toast('Codes copied.', 'success'); }
    catch (e) { toast('Copy failed - select the codes manually.', 'error'); }
  });
}

// Master-only view of a team user's 2FA: scan the user's secret into the
// master's own authenticator app as a backup (both apps then generate the
// same codes), see how many recovery codes remain, and reset the user's
// 2FA entirely if they lost their device - after which the user can
// enroll again from their own Two-factor (2FA) menu.
async function openUser2faAdminModal(user) {
  let info;
  try { info = await api.get(`/api/auth/2fa/admin/${user.id}`); }
  catch (e) { toast(e.message, 'error'); return; }

  const who = `${user.full_name} (${user.username})`;

  if (!info.enabled) {
    openModal(`2FA — ${who}`, `
      <p style="margin-top:0;">Two-factor authentication is <strong>off</strong> for this account.</p>
      <p class="small muted">The user can turn it on from their own <strong>Two-factor (2FA)</strong> button
      in the sidebar. Once they do, you can view their secret here as a backup and reset it if they lose their phone.</p>
    `, `<button class="btn btn-primary" id="doneBtn">Close</button>`);
    document.getElementById('doneBtn').addEventListener('click', closeModal);
    return;
  }

  openModal(`2FA — ${who}`, `
    <p style="margin-top:0;">2FA is <strong style="color:var(--success);">on</strong>.
    Recovery codes left: <strong>${info.recovery_codes_left}</strong>.</p>
    <p>Backup: scan this QR into <strong>your own</strong> authenticator app (or copy the secret).
    Your app will then generate the same 6-digit codes as the user's, so you can sign in for them
    or guide them in if they lose their device.</p>
    ${qrAndSecretBlock(info.uri, info.secret)}
    <p class="small muted" style="margin-top:12px;">Resetting wipes this user's secret and recovery codes.
    The user signs in with password only, then sets up 2FA again from their own menu.</p>
  `, `
    <button class="btn btn-ghost" id="closeBtn">Close</button>
    <button class="btn btn-danger" id="resetBtn">Reset user's 2FA</button>
  `);
  document.getElementById('closeBtn').addEventListener('click', closeModal);
  wireQrSecretCopyBtn();
  document.getElementById('resetBtn').addEventListener('click', () => {
    confirmAction(
      `Reset ${who}'s 2FA?`,
      'Their authenticator app and recovery codes will stop working. They can set up 2FA again themselves. Continue?',
      async () => {
        try {
          await api.post(`/api/auth/2fa/admin/${user.id}/reset`);
          toast(`${user.username}'s 2FA has been reset.`, 'success');
          closeModal();
          renderUsersTable();
        } catch (e) { toast(e.message, 'error'); }
      }
    );
  });
}

/* ---------------- sidebar + routing ---------------- */

const NAV_ITEMS = [
  { hash: '#dashboard', label: 'Dashboard', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="9" x="3" y="3" rx="1.5"/><rect width="7" height="5" x="14" y="3" rx="1.5"/><rect width="7" height="9" x="14" y="12" rx="1.5"/><rect width="7" height="5" x="3" y="16" rx="1.5"/></svg>', roles: ['master', 'maker', 'checker', 'approver'] },
  { hash: '#banks', label: 'Bank list', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 22h18"/><path d="M6 18v-7M10 18v-7M14 18v-7M18 18v-7"/><path d="M12 2 20 7H4z"/></svg>', roles: ['master', 'maker', 'checker', 'approver'] },
  { hash: '#reports', label: 'Report data', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8M16 13H8M16 17H8"/></svg>', roles: ['master', 'maker', 'checker', 'approver'] },
  { hash: '#purchase-orders', label: 'Purchase orders', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7.5 4.3 9 5.2"/><path d="M21 8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/></svg>', roles: ['master', 'maker', 'checker', 'approver'] },
  { hash: '#delete-requests', label: 'Delete requests', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3z"/><path d="M12 9v4M12 17h.01"/></svg>', roles: ['master', 'maker', 'checker', 'approver'] },
  { hash: '#activity', label: 'Activity', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>', roles: ['master', 'maker', 'checker', 'approver'] },
  { hash: '#users', label: 'Users', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/></svg>', roles: ['master'] },
  { hash: '#logs', label: 'Logs', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>', roles: ['master'] }
];

function renderSidebar() {
  const nav = document.getElementById('navList');
  nav.innerHTML = '<div class="nav-section-label">Menu</div>' + NAV_ITEMS
    .filter(item => item.roles.includes(CURRENT_USER.role))
    .map(item => `
      <div class="nav-item" data-hash="${item.hash}">
        <span class="icon">${item.icon}</span>
        <span>${item.label}</span>
        ${item.hash === '#delete-requests' ? '<span class="badge-count" id="pendingBadge" style="display:none;"></span>' : ''}
      </div>
    `).join('');

  nav.querySelectorAll('.nav-item').forEach(el => {
    el.addEventListener('click', () => navigate(el.dataset.hash));
  });

  refreshPendingBadge();
}

async function refreshPendingBadge() {
  const badge = document.getElementById('pendingBadge');
  if (!badge) return;
  try {
    const { requests } = await api.get('/api/delete-requests?status=pending');
    if (requests.length > 0) {
      badge.textContent = requests.length;
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  } catch (e) { /* ignore */ }
}

const ROUTES = {
  '#dashboard': { title: 'Dashboard', render: viewDashboard },
  '#banks': { title: 'Bank list', render: viewBanks },
  '#reports': { title: 'Report data', render: viewReports },
  '#purchase-orders': { title: 'Purchase orders', render: viewPurchaseOrders },
  '#delete-requests': { title: 'Delete requests', render: viewDeleteRequests },
  '#activity': { title: 'Activity', render: viewActivity },
  '#users': { title: 'Users', render: viewUsers },
  '#logs': { title: 'Logs', render: viewLogs }
};

function router() {
  const hash = currentHash;
  const route = ROUTES[hash];
  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.hash === hash);
  });
  if (!route) { navigate('#dashboard'); return; }
  LAST_STATE.hash = hash;
  saveLastState();
  pageTitle.textContent = route.title;
  content.innerHTML = '<div class="empty-state">Loading…</div>';
  route.render().catch(err => toast(err.message, 'error'));
}

/* ---------------- helpers ---------------- */

function esc(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, s => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[s]));
}

// Cells marked data-stop-propagation (status dropdown cells in list tables)
// must not trigger the row's click-to-open handler. Wired in JS instead of
// an inline onclick so the CSP can forbid inline scripts entirely.
function wireStopPropagation(scope) {
  (scope || document).querySelectorAll('[data-stop-propagation]').forEach(el => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });
}

function fmtDate(str) {
  if (!str) return '—';
  const d = new Date(str.includes('T') || str.includes(' ') ? str + (str.includes('Z') ? '' : 'Z') : str);
  if (isNaN(d)) return str;
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: APP_TIME_ZONE });
}

function fmtDateTime(str) {
  if (!str) return '—';
  const d = new Date(str.endsWith('Z') ? str : str.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return str;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: APP_TIME_ZONE });
}

function appNowParts() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: APP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date()).reduce((parts, part) => {
    parts[part.type] = part.value;
    return parts;
  }, {});
}

// Status text is escaped and the status-derived CSS class is limited to a
// safe charset, so a status value can never break out of the span/class.
function pill(status) {
  const s = String(status || '');
  return `<span class="pill pill-${s.replace(/[^a-zA-Z0-9_-]/g, '')}">${esc(s.replace(/_/g, ' '))}</span>`;
}
function safeClass(s) {
  return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

// Bank status has its own label set: 'pending' means none of the other
// three (schedule/ongoing/done) have happened yet for that bank, shown
// as "Not scheduled" rather than the raw DB value.
const BANK_STATUSES = ['pending', 'schedule', 'ongoing', 'done'];
const BANK_STATUS_LABELS = { pending: 'Not scheduled', schedule: 'Schedule', ongoing: 'Ongoing', done: 'Done' };
// Multi-select audit/report type picker, shared by purchase orders
// (audit_type) and banks (audit_report_types) - either can cover more than
// one type at once (e.g. VAPT and IS together), so this is a checkbox
// group instead of a single select, stored as a comma-separated list in
// one TEXT column. "Other" reveals a text box for one or more custom
// types (comma-separated); any stored value that isn't a standard type is
// treated as a custom one so nothing typed before this change is lost.
function multiTypeFieldHtml(fieldName, current, label) {
  const parts = (current || '').split(',').map(t => t.trim()).filter(Boolean);
  const standard = parts.filter(t => REPORT_TYPES.includes(t));
  const custom = parts.filter(t => !REPORT_TYPES.includes(t));
  const lower = label.toLowerCase();
  return `
    <div class="field">
      <label>${label}</label>
      <div class="check-chip-group" data-multi-type="${fieldName}">
        ${REPORT_TYPES.map(t => `
          <label class="check-chip">
            <input type="checkbox" name="${fieldName}__opt" value="${esc(t)}" ${standard.includes(t) ? 'checked' : ''} />
            <span>${t}</span>
          </label>
        `).join('')}
        <label class="check-chip">
          <input type="checkbox" data-multi-other-toggle="${fieldName}" ${custom.length ? 'checked' : ''} />
          <span>Other…</span>
        </label>
      </div>
      <input type="text" name="${fieldName}__other" data-multi-other="${fieldName}" placeholder="Other ${lower}(s), comma separated" value="${esc(custom.join(', '))}" autocomplete="off" style="margin-top:8px;${custom.length ? '' : 'display:none;'}" />
      <span class="small muted">Select every ${lower} that applies - more than one can be chosen.</span>
    </div>`;
}
function wireMultiTypeField(form, fieldName) {
  const group = form.querySelector(`[data-multi-type="${fieldName}"]`);
  const toggle = form.querySelector(`[data-multi-other-toggle="${fieldName}"]`);
  const other = form.querySelector(`[data-multi-other="${fieldName}"]`);
  toggle.addEventListener('change', () => {
    other.style.display = toggle.checked ? '' : 'none';
    if (toggle.checked) other.focus();
  });
}
// Folds the checkbox group + "other" text box into a single
// payload[fieldName] comma-separated string.
function collectMultiTypeField(form, payload, fieldName) {
  const checked = Array.from(form.querySelectorAll(`[data-multi-type="${fieldName}"] input[name="${fieldName}__opt"]:checked`)).map(i => i.value);
  const other = (form.querySelector(`[data-multi-other="${fieldName}"]`).value || '')
    .split(',').map(t => t.trim()).filter(Boolean);
  payload[fieldName] = [...checked, ...other].join(', ');
}

function bankStatusLabel(status) {
  return BANK_STATUS_LABELS[status] || status;
}
function bankStatusOptionsHtml(selected) {
  return BANK_STATUSES.map(s => `<option value="${s}" ${s === selected ? 'selected' : ''}>${bankStatusLabel(s)}</option>`).join('');
}
function bankStatusPill(status) {
  return `<span class="pill pill-${safeClass(status)}">${esc(bankStatusLabel(status))}</span>`;
}

// Report status is derived server-side from a bank's own reports (see
// withReportStatus in routes/banks.js) - not something anyone sets
// directly, so it only ever renders as a plain pill, never a dropdown.
const REPORT_STATUS_LABELS = { not_scheduled: 'Not started', ongoing: 'Ongoing', done: 'Done' };
function reportStatusPill(status) {
  return `<span class="pill pill-report-${safeClass(status)}">${esc(REPORT_STATUS_LABELS[status] || status)}</span>`;
}

function rolePill(role) {
  return `<span class="pill pill-role-${safeClass(role)}">${esc(role)}</span>`;
}

// Compact "who did what" list used inside the bank and report detail
// modals - a scoped slice of the audit log for just that one record.
function renderEntityLogList(logs) {
  if (logs.length === 0) {
    return '<p class="small muted">No activity recorded for this yet.</p>';
  }
  return `
    <div>
      ${logs.map(l => `
        <div class="activity-entry">
          <div class="time mono" style="width:150px;">${fmtDateTime(l.timestamp)}</div>
          <div class="desc"><strong>${esc(l.username)}</strong> — ${esc(l.details || l.action)}</div>
        </div>
      `).join('')}
    </div>
  `;
}

// Styled file picker: the native <input type="file"> (browser "Choose File"
// button + "No file chosen" text) is hidden and replaced with a themed
// button + file-name label that matches the rest of the form controls, so
// it reads as part of the UI instead of an unstyled browser widget. The
// real input keeps its id/name, so existing handlers that read .files[0]
// work unchanged.
function fileUploadHtml(inputId, nameAttr, opts) {
  const multiple = !!(opts && opts.multiple);
  if (!multiple) {
    return `
    <div class="file-upload" data-file-upload="${inputId}">
      <input type="file" class="file-input-hidden" id="${inputId}" name="${nameAttr || 'file'}" />
      <label class="file-upload-btn" for="${inputId}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5M12 3v12"/></svg>
        Choose file
      </label>
      <span class="file-upload-name" id="${inputId}Name">No file selected</span>
    </div>`;
  }
  // Multiple picker: a compact one-row drop zone (button + drag & drop
  // hint; the live "N files selected" count goes into the hint) with the
  // selected-files list BELOW it as a sibling - never inside the same
  // flex row. When a file is chosen the list's long nowrap name used to
  // win the row's flex space and crush the zone (flex-basis:0) into a
  // ~25px sliver on narrow modals. The list itself is height-capped in
  // CSS (.file-list) and scrolls internally once several files are picked.
  return `
    <div class="file-upload file-upload-multiple" data-file-upload="${inputId}">
      <input type="file" class="file-input-hidden" id="${inputId}" name="${nameAttr || 'file'}" multiple />
      <div class="file-upload-row">
        <label class="file-upload-btn" for="${inputId}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5M12 3v12"/></svg>
          Choose files
        </label>
        <span class="spacer"></span>
        <span class="small muted file-upload-hint" id="${inputId}Hint">or drag &amp; drop files here</span>
        ${(opts && opts.actionHtml) || ''}
      </div>
    </div>
    <ul class="file-list" id="${inputId}List" style="display:none;"></ul>`;
}
function fmtFileSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function wireFileUpload(inputId) {
  const input = document.getElementById(inputId);
  const label = document.getElementById(inputId + 'Name');   // single pickers only
  const hint = document.getElementById(inputId + 'Hint');    // multiple pickers only
  const list = document.getElementById(inputId + 'List');    // multiple pickers only
  if (!input) return;
  const multiple = input.multiple;

  const setFiles = (fileList) => {
    const dt = new DataTransfer();
    Array.from(fileList || []).forEach(f => dt.items.add(f));
    input.files = dt.files;
    render();
  };
  const render = () => {
    const files = Array.from(input.files || []);
    if (!multiple) {
      if (!label) return;
      label.textContent = files[0] ? files[0].name : 'No file selected';
      label.classList.toggle('has-file', files.length > 0);
      return;
    }
    if (hint) {
      hint.textContent = files.length === 0
        ? 'or drag & drop files here'
        : `${files.length} file${files.length === 1 ? '' : 's'} selected - drag & drop to add more`;
    }
    if (!list) return;
    list.style.display = files.length ? '' : 'none';
    list.innerHTML = files.map((f, i) => `
      <li class="file-list-item">
        <span class="file-list-name">${esc(f.name)}</span>
        <span class="small muted">${fmtFileSize(f.size)}</span>
        <button type="button" class="icon-btn file-list-remove" data-remove-file="${i}" title="Remove ${esc(f.name)}">&times;</button>
      </li>`).join('');
    list.querySelectorAll('[data-remove-file]').forEach(btn => btn.addEventListener('click', () => {
      const remaining = Array.from(input.files).filter((_, idx) => idx !== Number(btn.dataset.removeFile));
      setFiles(remaining);
    }));
  };

  input.addEventListener('change', render);

  // Drag & drop (multiple pickers only): drop files anywhere on the
  // picker area to add them alongside files chosen via the dialog.
  if (multiple) {
    const zone = input.closest('[data-file-upload]');
    if (zone) {
      ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.add('file-upload-drag');
      }));
      ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.remove('file-upload-drag');
      }));
      zone.addEventListener('drop', (e) => {
        if (e.dataTransfer && e.dataTransfer.files.length) {
          setFiles([...Array.from(input.files || []), ...Array.from(e.dataTransfer.files)]);
        }
      });
    }
  }
  render();
}

// Downloads a file through fetch instead of a browser navigation, so an
// expired session redirects to the login page instead of showing a raw
// JSON error, and failures surface as a toast. The suggested filename
// comes from the server's Content-Disposition header.
async function downloadViaFetch(url) {
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    toast('Download failed - network error.', 'error');
    return;
  }
  if (res.status === 401) {
    window.location.href = '/login?expired=1';
    return;
  }
  if (!res.ok) {
    let msg = `Download failed (${res.status}).`;
    try { const data = await res.json(); if (data && data.error) msg = data.error; } catch (e) { /* not json */ }
    toast(msg, 'error');
    return;
  }
  const blob = await res.blob();
  let name = 'download';
  const match = (res.headers.get('Content-Disposition') || '').match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (match) name = decodeURIComponent(match[1]);
  const a = document.createElement('a');
  const objectUrl = URL.createObjectURL(blob);
  a.href = objectUrl;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
}

function toast(message, type = 'default') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  toastStack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function openModal(title, bodyHtml, footHtml, opts) {
  const wide = opts && opts.wide;
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="modalBackdrop">
      <div class="modal ${wide ? 'modal-wide' : ''}">
        <div class="modal-head">
          <h3 id="modalTitle"></h3>
          <button class="modal-close" id="modalCloseBtn">&times;</button>
        </div>
        <div class="modal-body" id="modalBodyContent">${bodyHtml}</div>
        ${footHtml ? `<div class="modal-foot">${footHtml}</div>` : ''}
      </div>
    </div>
  `;
  // Titles are plain text (they often contain user-entered names) - set via
  // textContent so they can never be interpreted as HTML.
  document.getElementById('modalTitle').textContent = title;
  document.getElementById('modalCloseBtn').addEventListener('click', closeModal);
  document.getElementById('modalBackdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modalBackdrop') closeModal();
  });
}
function closeModal() { modalRoot.innerHTML = ''; }

// Prints only the open full-report's .print-area, in place - no new tab.
// The report is rendered into a hidden iframe (about:blank, titled with
// the report heading) and that iframe is printed. That keeps the
// browser's print header/footer from showing the dashboard URL
// (192.168.x.x:4000/dashboard.html#...) and the "Audit Tracker" page
// title, without opening the full page in another tab. The iframe is
// removed after printing. If iframe printing fails, falls back to
// printing this page with the document title temporarily swapped to
// the report heading.
function printReport(headerName) {
  const area = document.querySelector('.print-area');
  if (!area) { window.print(); return; }
  const heading = area.querySelector('h2');
  const docTitle = headerName || (heading ? heading.textContent.trim() : 'Report');
  const theme = document.documentElement.getAttribute('data-theme') || '';
  // Page header/footer drawn by the page itself (CSS @page margin boxes,
  // Chromium/Edge): bank name in the top-right corner, page number only
  // in the bottom-middle - no date/timestamp, no IP/URL. The browser's
  // own "Headers and footers" line (date/URL) is separate - turn it off
  // in the print dialog (More settings) so only these remain.
  // Embedded in a CSS content:"..." string in the print stylesheet below.
  // Escape backslashes/quotes AND all control characters (a newline could
  // otherwise break out of the declaration and inject extra CSS rules).
  const headerCssText = String(docTitle)
    .replace(/[\\"\r\n\u0000-\u001f\u007f]/g, c => ({ '\\': '\\\\', '"': '\\"' }[c] || ' '));

  // Remove any leftover print frame from a previous print.
  const old = document.getElementById('printFrame');
  if (old) old.remove();

  const frame = document.createElement('iframe');
  frame.id = 'printFrame';
  frame.title = docTitle;
  // Off-screen but rendered (display:none / visibility:hidden frames
  // are skipped by some browsers when printing): 1px, transparent,
  // pushed outside the viewport, and non-interactive.
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
  document.body.appendChild(frame);

  const cleanup = () => { setTimeout(() => { try { frame.remove(); } catch (e) { /* ignore */ } }, 500); };
  const fallbackPrint = () => {
    try { frame.remove(); } catch (e) { /* ignore */ }
    const origTitle = document.title;
    document.title = docTitle;
    const restore = () => { document.title = origTitle; window.removeEventListener('afterprint', restore); };
    window.addEventListener('afterprint', restore);
    window.print();
    setTimeout(restore, 1000);
  };

  try {
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc || !win) { fallbackPrint(); return; }
    doc.open();
    doc.write(
      '<!DOCTYPE html><html lang="en"' + (theme ? ' data-theme="' + theme + '"' : '') + '>' +
      '<head><meta charset="UTF-8" />' +
      '<title>' + esc(docTitle) + '</title>' +
      '<link rel="stylesheet" href="/css/style.css" />' +
      '<style>@page{margin:20mm 12mm 16mm 12mm;' +
      '@top-right{content:"' + headerCssText + '";font-family:"Outfit",sans-serif;font-size:9pt;color:#666;}' +
      '@bottom-center{content:counter(page) " / " counter(pages);font-family:"Outfit",sans-serif;font-size:9pt;color:#666;}' +
      '}' +
      'html,body{overflow:visible;}body{margin:0;}' +
      '.activity-trail-scroll,.scroll-panel{max-height:none !important;overflow:visible !important;border:none !important;padding:0 !important;}' +
      '*{scrollbar-width:none !important;}*::-webkit-scrollbar{display:none !important;}</style>' +
      '</head><body>' + area.outerHTML + '</body></html>'
    );
    doc.close();
    win.addEventListener('afterprint', cleanup);
    const doPrint = () => { try { win.focus(); win.print(); } catch (e) { fallbackPrint(); } };
    if (doc.readyState === 'complete') setTimeout(doPrint, 250);
    else win.onload = () => setTimeout(doPrint, 250);
  } catch (e) {
    fallbackPrint();
  }
}

function isMaster() { return CURRENT_USER.role === 'master'; }

// Level-1 rule (mirrors middleware/auth.js): a bank whose code starts
// at "Level-1" (legacy "Level1"/"Level 1", and ranges like "Level1-2"
// that start at 1, also count) - the ONLY extra right is that any
// signed-in user, whatever their role level, may set that bank's REPORT
// status (in Report data) to any status. Bank edit/add/delete stay
// master-only (no Edit option for non-master users in the bank list,
// even for Level-1 banks), and PO status changes from the list stay
// master-only. Level > 1 keeps the previous role-based rules.
function parseBankLevel(code) {
  if (!code) return null;
  const m = String(code).trim().toLowerCase().match(/level\D*(\d+)/);
  if (!m) return null;
  return parseInt(m[1], 10);
}
function isLevel1Bank(bank) { return !!bank && parseBankLevel(bank.code) === 1; }

/* ================================================================
   DASHBOARD
   ================================================================ */

let dashboardFy = '';

async function viewDashboard() {
  const stats = await api.get('/api/dashboard/stats' + (dashboardFy ? `?fy=${dashboardFy}` : ''));

  const statCard = (label, value, hash, valueClass) => `
    <div class="stat-card" data-goto="${esc(hash)}" style="cursor:pointer;">
      <div class="label">${esc(label)}</div>
      <div class="value ${safeClass(valueClass || '')}">${esc(value)}</div>
    </div>
  `;

  const masterExtras = isMaster() ? `
    ${statCard('Users (non-master)', stats.total_users, '#users')}
    ${statCard('Actions logged today', stats.actions_today, '#logs', 'accent')}
  ` : `
    ${statCard('Activity entries logged today', stats.my_activity_today, '#activity', 'accent')}
  `;

  const STATUS_LABELS = {
    draft: 'Reports — draft',
    submitted: 'Pending for check',
    checked: 'Pending for approve',
    approved: 'Reports — approved',
    rejected: 'Reports — rejected',
    closed: 'Reports — closed'
  };
  const statusCards = stats.reports_by_status
    .map(r => statCard(STATUS_LABELS[r.status] || `Reports — ${r.status}`, r.count, '#reports'))
    .join('');

  content.innerHTML = `
    <div class="panel-toolbar" style="margin-bottom:16px;">
      <label class="small muted" style="margin-right:4px;">Financial year:</label>
      <select id="dashboardFyFilter">
        ${fyOptionsHtml(dashboardFy, true)}
      </select>
      <a class="btn btn-success btn-sm" id="exportFyBtn" href="/api/exports/financial-year${dashboardFy ? '?fy=' + encodeURIComponent(dashboardFy) : ''}">Export to Excel (workbook)</a>
    </div>

    <div class="stat-grid">
      ${statCard('Total banks', stats.total_banks, '#banks')}
      ${statCard('Total reports', stats.total_reports, '#reports')}
      ${statusCards}
      ${statCard('Purchase orders', stats.total_purchase_orders, '#purchase-orders')}
      ${statCard('POs awaiting receipt', stats.po_awaiting_receipt, '#purchase-orders', stats.po_awaiting_receipt > 0 ? 'warn' : '')}
      ${masterExtras}
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>Recently updated reports</h2>
      </div>
      <div class="panel-body" style="padding:0;">
        ${stats.recent_reports.length === 0 ? emptyState('No reports yet.') : `
          <table>
            <thead><tr><th>Report</th><th>Financial year</th><th>Bank</th><th>Status</th><th>Updated</th></tr></thead>
            <tbody>
              ${stats.recent_reports.map(r => `
                <tr class="bank-row" data-open-report="${r.id}" style="cursor:pointer;">
                  <td><strong>${esc(r.title)}</strong></td>
                  <td class="mono small">${r.financial_year ? 'F.Y. ' + esc(r.financial_year) : '—'}</td>
                  <td>${esc(r.bank_name)}</td>
                  <td>${pill(r.status)}</td>
                  <td class="mono">${fmtDateTime(r.updated_at)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `}
      </div>
    </div>
  `;

  document.getElementById('dashboardFyFilter').addEventListener('change', (e) => {
    dashboardFy = e.target.value;
    viewDashboard();
  });
  content.querySelectorAll('[data-goto]').forEach(el => el.addEventListener('click', () => {
    navigate(el.dataset.goto);
  }));
  content.querySelectorAll('[data-open-report]').forEach(row => row.addEventListener('click', () => {
    openReportDetail(row.dataset.openReport);
  }));
}

function emptyState(msg, glyph = '&#9679;') {
  return `<div class="empty-state"><div class="glyph">${glyph}</div><p>${msg}</p></div>`;
}

/* ================================================================
   BANKS
   ================================================================ */

let bankPageState = { page: 1, pageSize: loadPageSize('bank', 10) };
let bankListCache = [];

async function viewBanks() {
  const { banks } = await api.get('/api/banks');
  BANKS_CACHE = banks;

  content.innerHTML = `
    <div class="panel panel-fill">
      <div class="panel-head">
        <h2>Banks under audit</h2>
        <div class="panel-toolbar">
          <input type="text" id="bankSearch" placeholder="Search name or code…" />
          <select id="bankStatusFilter">
            <option value="">All status</option>
            ${BANK_STATUSES.map(s => `<option value="${s}">${bankStatusLabel(s)}</option>`).join('')}
          </select>
          <select id="bankFyFilter">
            ${fyOptionsHtml('', true)}
          </select>
          ${isMaster() ? '<button class="btn btn-primary btn-sm" id="addBankBtn">+ Add bank</button>' : ''}
        </div>
      </div>
      <div class="panel-body" style="padding:0;">
        <div id="banksTableWrap"></div>
      </div>
    </div>
  `;

  if (isMaster()) document.getElementById('addBankBtn').addEventListener('click', () => openBankModal());
  document.getElementById('bankSearch').addEventListener('input', debounce(() => fetchBanks(), 250));
  document.getElementById('bankStatusFilter').addEventListener('change', () => fetchBanks());
  document.getElementById('bankFyFilter').addEventListener('change', () => fetchBanks());

  // Restore what the user was looking at last time (filters, page, sort)
  // so the list opens exactly as they left it after a re-login.
  bankPageState = { page: 1, pageSize: loadPageSize('bank', 10) };
  applySavedFilters('bank');
  const savedBankSort = LAST_STATE.sorts.bank;
  if (savedBankSort) bankSortState = { key: savedBankSort.key || null, dir: savedBankSort.dir || 'asc' };
  if (LAST_STATE.pages.bank) bankPageState.page = LAST_STATE.pages.bank;
  fetchBanks(false);
}

// Hits the API. By default resets to page 1 (search/filter changed - the
// result set is different, so page 1 is the right place to land). Pass
// resetPage=false for a plain data refresh after an edit/add/delete so the
// user stays on whichever page they were looking at. Pagination clicks
// below call renderBankTablePage() directly instead, reusing the
// already-fetched list with no refetch at all.
async function fetchBanks(resetPage = true) {
  const q = document.getElementById('bankSearch').value.trim();
  const status = document.getElementById('bankStatusFilter').value;
  const fy = document.getElementById('bankFyFilter').value;
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (fy) params.set('fy', fy);
  if (status) params.set('status', status);

  const { banks } = await api.get('/api/banks?' + params.toString());
  bankListCache = banks;
  BANKS_CACHE = banks;
  if (resetPage) bankPageState.page = 1;
  renderBankTablePage();
}

// Kept for backwards-compat with call sites that just want "refresh the
// bank list after a mutation" - same as fetchBanks(), but stays on the
// current page rather than jumping back to page 1.
async function renderBankTable() {
  await fetchBanks(false);
}

let bankSortState = { key: null, dir: 'asc' };

function renderBankTablePage() {
  rememberListState('bank', bankPageState, bankSortState);
  const wrap = document.getElementById('banksTableWrap');
  const sorted = sortRows(bankListCache, bankSortState);
  const total = sorted.length;

  if (total === 0) {
    wrap.innerHTML = emptyState(isMaster() ? 'No banks found. Add one to get started.' : 'No banks found.');
    return;
  }

  const totalPages = Math.max(1, Math.ceil(total / bankPageState.pageSize));
  if (bankPageState.page > totalPages) bankPageState.page = totalPages;
  const start = (bankPageState.page - 1) * bankPageState.pageSize;
  const pageItems = sorted.slice(start, start + bankPageState.pageSize);
  // Action column (Edit/Delete) is master-only - no Edit option is
  // provided to any other user, even for Level-1 banks. The Level-1
  // exception is only report status in Report data.
  const showActions = isMaster();

  wrap.innerHTML = `
    <div class="table-scroll">
    <table>
      <thead><tr>
        ${sortableTh('Name', 'name', bankSortState)}
        ${sortableTh('Code', 'code', bankSortState, 'text-center')}
        <th>Contact</th>
        ${sortableTh('Purchase orders', 'po_count', bankSortState, 'text-center')}
        ${sortableTh('Audit status', 'status', bankSortState, 'text-center')}
        ${sortableTh('Report status', 'report_status', bankSortState, 'text-center')}
        ${sortableTh('Financial year', 'financial_year', bankSortState, 'text-center')}
        ${sortableTh('Added by', 'created_by_name', bankSortState, 'text-center')}
        ${showActions ? '<th></th>' : ''}
      </tr></thead>
      <tbody>
        ${pageItems.map(b => `
          <tr class="bank-row" data-open-bank="${b.id}" style="cursor:pointer;">
            <td><strong>${esc(b.name)}</strong></td>
            <td class="mono text-center">${esc(b.code || '—')}</td>
            <td>${esc(b.contact_person || '—')}${b.contact_phone ? `<br/><span class="small muted">${esc(b.contact_phone)}</span>` : ''}${b.contact_email ? `<br/><span class="small muted">${esc(b.contact_email)}</span>` : ''}</td>
            <td class="mono small text-center">${b.po_count || 0}</td>
            <td class="text-center" data-stop-propagation>
              <select class="status-pill-select s-${b.status}" data-bank-id="${b.id}" title="Change status">${bankStatusOptionsHtml(b.status)}</select>
            </td>
            <td class="text-center" data-report-status-cell="${b.id}">${reportStatusPill(b.report_status)}</td>
            <td class="mono small text-center">${b.financial_year ? 'F.Y. ' + esc(b.financial_year) : '<span class="muted">Not set</span>'}</td>
            <td class="small muted text-center">${esc(b.created_by_name)}</td>
            ${showActions ? `
              <td>
                <div class="row-actions">
                  <button class="btn btn-ghost btn-sm" data-edit="${b.id}">Edit</button>
                  <button class="btn btn-danger btn-sm" data-delete="${b.id}">Delete</button>
                </div>
              </td>
            ` : ''}
          </tr>
        `).join('')}
      </tbody>
    </table>
    </div>
    ${paginationBar(total, bankPageState, 'bank')}
  `;

  // Any signed-in user can change a bank's Audit status straight from the
  // list. The select looks like the status pill (same colours) and opens
  // the normal themed dropdown; the cached row is updated in place so the
  // page/scroll position doesn't change.
  wrap.querySelectorAll('.status-pill-select').forEach(sel => {
    sel.addEventListener('click', (e) => e.stopPropagation());
    sel.addEventListener('change', async (e) => {
      e.stopPropagation();
      const prev = (bankListCache.find(x => String(x.id) === sel.dataset.bankId) || {}).status;
      try {
        await api.put(`/api/banks/${sel.dataset.bankId}/status`, { status: sel.value });
        const cached = bankListCache.find(x => String(x.id) === sel.dataset.bankId);
        if (cached) cached.status = sel.value;
        sel.className = `status-pill-select s-${sel.value}`;
        // Report status is derived from Audit status + this bank's reports
        // (see routes/banks.js), so it can change too - re-fetch this one
        // bank rather than the whole list, and patch just its pill in place.
        const { bank: freshBank } = await api.get(`/api/banks/${sel.dataset.bankId}`);
        if (cached) cached.report_status = freshBank.report_status;
        const reportCell = wrap.querySelector(`[data-report-status-cell="${sel.dataset.bankId}"]`);
        if (reportCell) reportCell.innerHTML = reportStatusPill(freshBank.report_status);
        toast('Bank status updated.', 'success');
      } catch (err) {
        toast(err.message, 'error');
        if (prev) { sel.value = prev; sel.className = `status-pill-select s-${prev}`; }
      }
    });
  });

  // Row click opens the read-only(ish) detail view for everyone. Buttons
  // inside the row stop propagation so "Edit"/"Delete" etc. don't also
  // trigger the row's click-to-open behaviour.
  wireStopPropagation(wrap);
  wrap.querySelectorAll('[data-open-bank]').forEach(row => row.addEventListener('click', () => {
    openBankDetailModal(row.dataset.openBank);
  }));
  wrap.querySelectorAll('[data-edit]').forEach(btn => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const bank = bankListCache.find(x => x.id == btn.dataset.edit);
    openBankModal(bank);
  }));
  wrap.querySelectorAll('[data-delete]').forEach(btn => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    confirmAction(
      'Delete bank',
      'This permanently deletes the bank record. This cannot be undone. Continue?',
      async () => {
        await api.del(`/api/banks/${btn.dataset.delete}`);
        toast('Bank deleted.', 'success');
        closeModal();
        fetchBanks(false);
      }
    );
  }));
  wireSortableHeaders(wrap, bankSortState, renderBankTablePage);
  wirePagination('bank', bankPageState, total, renderBankTablePage);
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// Shared client-side pagination bar: a page-size dropdown (10/20/50) on the
// left, prev/next + "go to page" on the right. `state` is a plain
// { page, pageSize } object the caller owns; `rerenderFn` is called after
// any pagination control changes it (no network refetch - the caller is
// expected to already have the full filtered list in memory).
// Generic click-to-sort column headers, reused across every list table.
// `sortState` is a small mutable { key, dir } object owned by the caller.
function sortRows(rows, sortState) {
  if (!sortState || !sortState.key) return rows;
  const copy = [...rows];
  copy.sort((a, b) => {
    let av = a[sortState.key];
    let bv = b[sortState.key];
    if (av === null || av === undefined) av = '';
    if (bv === null || bv === undefined) bv = '';
    if (typeof av === 'string') av = av.toLowerCase();
    if (typeof bv === 'string') bv = bv.toLowerCase();
    if (av < bv) return sortState.dir === 'asc' ? -1 : 1;
    if (av > bv) return sortState.dir === 'asc' ? 1 : -1;
    return 0;
  });
  return copy;
}

function sortableTh(label, key, sortState, extraClass) {
  const active = sortState && sortState.key === key;
  const arrow = active ? (sortState.dir === 'asc' ? ' &#9650;' : ' &#9660;') : '';
  return `<th class="sortable-th${extraClass ? ' ' + extraClass : ''}" data-sort-key="${key}" style="cursor:pointer; user-select:none;">${label}${arrow}</th>`;
}

function wireSortableHeaders(container, sortState, onChange) {
  container.querySelectorAll('.sortable-th').forEach(th => th.addEventListener('click', () => {
    const key = th.dataset.sortKey;
    if (sortState.key === key) {
      sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
    } else {
      sortState.key = key;
      sortState.dir = 'asc';
    }
    onChange();
  }));
}

// "Show N per page" is remembered per list (bank/report/po) across
// refreshes/sessions, instead of always resetting to 10.
function loadPageSize(key, fallback) {
  try {
    const v = parseInt(localStorage.getItem(`audit-tracker-pagesize-${key}`), 10);
    return [10, 20, 50].includes(v) ? v : fallback;
  } catch (e) { return fallback; }
}
function savePageSize(key, size) {
  try { localStorage.setItem(`audit-tracker-pagesize-${key}`, String(size)); } catch (e) { /* ignore */ }
}

function paginationBar(totalItems, state, idPrefix) {
  const totalPages = Math.max(1, Math.ceil(totalItems / state.pageSize));
  if (state.page > totalPages) state.page = totalPages;
  if (state.page < 1) state.page = 1;
  return `
    <div class="pagination-bar-sticky" style="display:flex; align-items:center; justify-content:space-between; padding:12px 18px; border-top:1px solid var(--border); flex-wrap:wrap; gap:10px;">
      <div style="display:flex; align-items:center; gap:8px; font-size:12.5px;" class="muted">
        Show
        <select id="${idPrefix}PageSize" style="padding:5px 8px; border:1px solid var(--border); border-radius:4px; font-size:12.5px;">
          ${[10, 20, 50].map(n => `<option value="${n}" ${state.pageSize === n ? 'selected' : ''}>${n}</option>`).join('')}
        </select>
        per page · ${totalItems} total
      </div>
      <div style="display:flex; align-items:center; gap:6px;">
        <button class="btn btn-ghost btn-sm" id="${idPrefix}PrevBtn" ${state.page <= 1 ? 'disabled' : ''}>Prev</button>
        <span class="small muted">Page ${state.page} of ${totalPages}</span>
        <button class="btn btn-ghost btn-sm" id="${idPrefix}NextBtn" ${state.page >= totalPages ? 'disabled' : ''}>Next</button>
        <input type="number" id="${idPrefix}GoInput" min="1" max="${totalPages}" placeholder="#" style="width:52px; padding:5px 6px; border:1px solid var(--border); border-radius:4px; font-size:12.5px;" />
        <button class="btn btn-ghost btn-sm" id="${idPrefix}GoBtn">Go</button>
      </div>
    </div>
  `;
}

function wirePagination(idPrefix, state, totalItems, rerenderFn) {
  const totalPages = Math.max(1, Math.ceil(totalItems / state.pageSize));
  document.getElementById(`${idPrefix}PageSize`).addEventListener('change', (e) => {
    state.pageSize = parseInt(e.target.value, 10);
    state.page = 1;
    savePageSize(idPrefix, state.pageSize);
    rerenderFn();
  });
  document.getElementById(`${idPrefix}PrevBtn`).addEventListener('click', () => {
    if (state.page > 1) { state.page--; rerenderFn(); }
  });
  document.getElementById(`${idPrefix}NextBtn`).addEventListener('click', () => {
    if (state.page < totalPages) { state.page++; rerenderFn(); }
  });
  document.getElementById(`${idPrefix}GoBtn`).addEventListener('click', () => {
    const input = document.getElementById(`${idPrefix}GoInput`);
    const n = parseInt(input.value, 10);
    if (n >= 1 && n <= totalPages) { state.page = n; rerenderFn(); }
  });
}

// Everyone can open this - it shows bank info plus every report linked to
// it (with status), so a maker/checker/approver can see full context.
// Footer controls: Edit/Delete are master-only (no Edit for non-master
// users, even on Level-1 banks - the Level-1 exception is only report
// status in Report data, see the Level-1 rule above).
async function openBankDetailModal(id) {
  const [{ bank }, { reports }, { orders }, { logs }] = await Promise.all([
    api.get(`/api/banks/${id}`),
    api.get(`/api/reports?bank_id=${id}`),
    api.get(`/api/purchase-orders?bank_id=${id}`),
    api.get(`/api/logs/entity?entity_type=bank&entity_id=${id}`)
  ]);
  // Purchase orders can carry their own financial year (independent of
  // the bank's), so scope this bank's view to the ones that match -
  // reports don't need this, since they always inherit the bank's year.
  const matchingOrders = orders.filter(o => !bank.financial_year || !o.financial_year || o.financial_year === bank.financial_year);

  openModal(bank.name, `
    <div class="two-pane">
      <div>
        <div class="detail-grid" style="margin-bottom:18px;">
          <dt>Code</dt><dd class="mono">${esc(bank.code || '—')}</dd>
          <dt>Audit status</dt><dd>${bankStatusPill(bank.status)}</dd>
          <dt>Report status</dt><dd>${reportStatusPill(bank.report_status)}</dd>
          <dt>Financial year</dt><dd>${bank.financial_year ? 'F.Y. ' + esc(bank.financial_year) : '<span class="muted">Not set</span>'}</dd>
          <dt>Audit report types</dt><dd>${bank.audit_report_types ? esc(bank.audit_report_types) : '<span class="muted">Not set</span>'}</dd>
          <dt>Contact person</dt><dd>${esc(bank.contact_person || '—')}</dd>
          <dt>Contact email</dt><dd>${esc(bank.contact_email || '—')}</dd>
          <dt>Contact phone</dt><dd>${esc(bank.contact_phone || '—')}</dd>
          <dt>Address</dt><dd>${esc(bank.address || '—')}</dd>
          <dt>Notes</dt><dd>${esc(bank.notes || '—')}</dd>
          <dt>Added by</dt><dd>${esc(bank.created_by_name)} · <span class="mono small">${fmtDate(bank.created_at)}</span></dd>
        </div>

        <h3 style="font-size:13.5px; margin: 0 0 10px;">Reports for this bank (${reports.length})</h3>
        ${reports.length === 0 ? '<p class="small muted">No reports have been added for this bank yet.</p>' : `
          <table>
            <thead><tr><th>Title</th><th>Type</th><th>Status</th><th>Updated</th></tr></thead>
            <tbody>
              ${reports.map(r => `
                <tr class="bank-row" data-open-report="${r.id}" style="cursor:pointer;">
                  <td>${esc(r.title)}</td>
                  <td class="small muted">${esc(r.report_type || '—')}</td>
                  <td>${pill(r.status)}</td>
                  <td class="mono small">${fmtDateTime(r.updated_at)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `}

        <h3 style="font-size:13.5px; margin: 18px 0 10px;">Purchase orders for this bank (${matchingOrders.length})${orders.length > matchingOrders.length ? `<span class="small muted"> — ${orders.length - matchingOrders.length} from other years hidden</span>` : ''}</h3>
        ${matchingOrders.length === 0 ? '<p class="small muted">No purchase orders for this bank\'s financial year yet.</p>' : `
          <table>
            <thead><tr><th>PO number</th><th>Status</th><th>Sent</th><th>Received</th></tr></thead>
            <tbody>
              ${matchingOrders.map(p => `
                <tr class="bank-row" data-open-po="${p.id}" style="cursor:pointer;">
                  <td>${esc(p.po_number || '—')}</td>
                  <td>${poStatusPill(p.status)}</td>
                  <td class="mono small">${fmtDate(p.date_sent)}</td>
                  <td class="mono small">${fmtDate(p.date_received)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        `}
      </div>

      <div>
        <h3 style="font-size:13.5px; margin: 0 0 10px;">Recent activity</h3>
        <div class="scroll-panel">${renderEntityLogList(logs)}</div>
      </div>
    </div>
  `, `
    <button class="btn btn-ghost" id="fullBankReportBtn">Full report</button>
    ${isMaster() ? '<button class="btn btn-ghost" id="editFromDetailBtn">Edit</button>' : ''}
    <select id="statusFromDetailSelect" class="btn-sm" style="padding:8px 10px; border-radius:6px; border:1px solid var(--border);">
      ${bankStatusOptionsHtml(bank.status)}
    </select>
    ${isMaster() ? '<button class="btn btn-danger" id="deleteFromDetailBtn">Delete</button>' : ''}
    <button class="btn btn-primary" id="closeDetailBtn">Close</button>
  `, { wide: true });

  document.getElementById('closeDetailBtn').addEventListener('click', closeModal);
  // "Full report" goes straight to the print preview - no intermediate
  // full-report modal to click through first.
  document.getElementById('fullBankReportBtn').addEventListener('click', () => openBankFullReport(id, true));
  modalRoot.querySelectorAll('[data-open-report]').forEach(row => row.addEventListener('click', () => {
    openReportDetail(row.dataset.openReport);
  }));
  modalRoot.querySelectorAll('[data-open-po]').forEach(row => row.addEventListener('click', () => {
    openPODetail(row.dataset.openPo);
  }));

  document.getElementById('statusFromDetailSelect').addEventListener('change', async (e) => {
    try {
      await api.put(`/api/banks/${bank.id}/status`, { status: e.target.value });
      toast('Bank status updated.', 'success');
      renderBankTable();
    } catch (err) { toast(err.message, 'error'); }
  });

  if (isMaster()) {
    document.getElementById('editFromDetailBtn').addEventListener('click', () => {
      closeModal();
      openBankModal(bank);
    });
    document.getElementById('deleteFromDetailBtn').addEventListener('click', () => {
      confirmAction('Delete bank', 'This permanently deletes the bank record. This cannot be undone. Continue?', async () => {
        await api.del(`/api/banks/${bank.id}`);
        toast('Bank deleted.', 'success');
        closeModal();
        renderBankTable();
      });
    });
  }
}

// A single, printable page covering everything about one bank: its
// details, every report against it (with attachments), and its full
// activity trail. "Print" uses the browser's own print-to-PDF - no new
// server dependency needed for that.
async function openBankFullReport(id, autoPrint) {
  const [{ bank }, { reports }, { logs }] = await Promise.all([
    api.get(`/api/banks/${id}`),
    api.get(`/api/reports?bank_id=${id}`),
    api.get(`/api/logs/entity?entity_type=bank&entity_id=${id}&limit=500`)
  ]);

  const reportsWithAttachments = await Promise.all(
    reports.map(r => api.get(`/api/reports/${r.id}`).then(d => ({ ...r, attachments: d.attachments })))
  );

  const printAreaHtml = `
    <div class="print-area">
      <div class="no-print print-actions-top">
        <button class="btn btn-ghost btn-sm" id="printBankReportTopBtn">Print / Save as PDF</button>
      </div>
      <h2 style="margin:0 0 2px;">${esc(bank.name)}</h2>
      <p class="small muted" style="margin:0 0 20px;">Bank audit report</p>`;

  if (autoPrint) {
    // Direct to print preview: render the print area off-screen (never
    // shown as a modal) and print it straight away.
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-9999px;top:0;width:900px;visibility:hidden;';
    holder.innerHTML = printAreaHtml + `
      <div class="detail-grid" style="margin-bottom:20px;">
        <dt>Code</dt><dd class="mono">${esc(bank.code || '—')}</dd>
        <dt>Audit status</dt><dd>${bankStatusPill(bank.status)}</dd>
        <dt>Report status</dt><dd>${reportStatusPill(bank.report_status)}</dd>
        <dt>Financial year</dt><dd>${bank.financial_year ? 'F.Y. ' + esc(bank.financial_year) : '—'}</dd>
        <dt>Audit report types</dt><dd>${bank.audit_report_types ? esc(bank.audit_report_types) : '—'}</dd>
        <dt>Contact person</dt><dd>${esc(bank.contact_person || '—')}</dd>
        <dt>Contact email</dt><dd>${esc(bank.contact_email || '—')}</dd>
        <dt>Contact phone</dt><dd>${esc(bank.contact_phone || '—')}</dd>
        <dt>Address</dt><dd>${esc(bank.address || '—')}</dd>
        <dt>Notes</dt><dd>${esc(bank.notes || '—')}</dd>
      </div>

      <h3 style="font-size:14px;">Reports (${reportsWithAttachments.length})</h3>
      ${reportsWithAttachments.length === 0 ? '<p class="small muted">No reports for this bank.</p>' : reportsWithAttachments.map(r => `
        <div style="border:1px solid var(--border); border-radius:6px; padding:12px 14px; margin-bottom:10px;">
          <div style="display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:8px;">
            <strong>${esc(r.title)}</strong>
            ${pill(r.status)}
          </div>
          <div class="small muted" style="margin:4px 0 8px;">${esc(r.report_type || 'No type set')} &middot; updated ${fmtDateTime(r.updated_at)}</div>
          ${r.description ? `<div class="small" style="margin-bottom:8px;">${esc(r.description)}</div>` : ''}
          ${r.remark ? `<div class="small muted">Remark: ${esc(r.remark)}</div>` : ''}
          <div class="small" style="margin-top:8px;">
            Attachments: ${r.attachments.length === 0 ? 'none' : r.attachments.map(a => esc(a.original_name)).join(', ')}
          </div>
        </div>
      `).join('')}

      <h3 style="font-size:14px; margin-top:22px;">Full activity trail (${logs.length})</h3>
      <div class="activity-trail-scroll">${renderEntityLogList(logs)}</div>
    </div>`;
    document.body.appendChild(holder);
    try { printReport(bank.name); } finally { setTimeout(() => holder.remove(), 1000); }
    return;
  }

  openModal(`Full report — ${bank.name}`, printAreaHtml + `

      <div class="detail-grid" style="margin-bottom:20px;">
        <dt>Code</dt><dd class="mono">${esc(bank.code || '—')}</dd>
        <dt>Audit status</dt><dd>${bankStatusPill(bank.status)}</dd>
        <dt>Report status</dt><dd>${reportStatusPill(bank.report_status)}</dd>
        <dt>Financial year</dt><dd>${bank.financial_year ? 'F.Y. ' + esc(bank.financial_year) : '—'}</dd>
        <dt>Audit report types</dt><dd>${bank.audit_report_types ? esc(bank.audit_report_types) : '—'}</dd>
        <dt>Contact person</dt><dd>${esc(bank.contact_person || '—')}</dd>
        <dt>Contact email</dt><dd>${esc(bank.contact_email || '—')}</dd>
        <dt>Contact phone</dt><dd>${esc(bank.contact_phone || '—')}</dd>
        <dt>Address</dt><dd>${esc(bank.address || '—')}</dd>
        <dt>Notes</dt><dd>${esc(bank.notes || '—')}</dd>
      </div>

      <h3 style="font-size:14px;">Reports (${reportsWithAttachments.length})</h3>
      ${reportsWithAttachments.length === 0 ? '<p class="small muted">No reports for this bank.</p>' : reportsWithAttachments.map(r => `
        <div style="border:1px solid var(--border); border-radius:6px; padding:12px 14px; margin-bottom:10px;">
          <div style="display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:8px;">
            <strong>${esc(r.title)}</strong>
            ${pill(r.status)}
          </div>
          <div class="small muted" style="margin:4px 0 8px;">${esc(r.report_type || 'No type set')} &middot; updated ${fmtDateTime(r.updated_at)}</div>
          ${r.description ? `<div class="small" style="margin-bottom:8px;">${esc(r.description)}</div>` : ''}
          ${r.remark ? `<div class="small muted">Remark: ${esc(r.remark)}</div>` : ''}
          <div class="small" style="margin-top:8px;">
            Attachments: ${r.attachments.length === 0 ? 'none' : r.attachments.map(a => esc(a.original_name)).join(', ')}
          </div>
        </div>
      `).join('')}

      <h3 style="font-size:14px; margin-top:22px;">Full activity trail (${logs.length})</h3>
      <div class="activity-trail-scroll">${renderEntityLogList(logs)}</div>
    </div>
  `, `
    <button class="btn btn-ghost no-print" id="printBankReportBtn">Print / Save as PDF</button>
    <button class="btn btn-primary no-print" id="closeReportBtn">Close</button>
  `, { wide: true });

  document.getElementById('closeReportBtn').addEventListener('click', closeModal);
  document.getElementById('printBankReportBtn').addEventListener('click', printReport);
  document.getElementById('printBankReportTopBtn').addEventListener('click', printReport);
}

function openBankModal(bank) {
  const editing = !!bank;
  openModal(editing ? 'Edit bank' : 'Add bank', `
    <form id="bankForm">
      <div class="field"><label>Bank name *</label><input type="text" name="name" required maxlength="200" value="${esc(bank?.name)}" /></div>
      <div class="two-col">
        <div class="field"><label>Code / level</label><input type="text" name="code" value="${esc(bank?.code)}" placeholder="e.g. Level-1" /></div>
        <div class="field">
          <label>Financial year *</label>
          <select name="financial_year" required>
            ${fyOptionsHtml(bank?.financial_year, false)}
          </select>
        </div>
      </div>
      <div class="two-col">
        <div class="field"><label>Contact person</label><input type="text" name="contact_person" value="${esc(bank?.contact_person)}" /></div>
        <div class="field"><label>Contact email</label><input type="email" name="contact_email" value="${esc(bank?.contact_email)}" /></div>
      </div>
      <div class="two-col">
        <div class="field"><label>Contact phone</label><input type="text" name="contact_phone" value="${esc(bank?.contact_phone)}" /></div>
      </div>
      ${multiTypeFieldHtml('audit_report_types', bank?.audit_report_types, 'Audit report type')}
      <div class="field"><label>Address</label><textarea name="address">${esc(bank?.address)}</textarea></div>
      <div class="field"><label>Notes</label><textarea name="notes" maxlength="2000">${esc(bank?.notes)}</textarea></div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">${editing ? 'Save changes' : 'Add bank'}</button>
  `);

  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  wireMultiTypeField(document.getElementById('bankForm'), 'audit_report_types');
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('bankForm');
    if (!form.reportValidity()) return;
    const fd = new FormData(form);
    const payload = Object.fromEntries(fd.entries());
    collectMultiTypeField(form, payload, 'audit_report_types');
    try {
      if (editing) {
        await api.put(`/api/banks/${bank.id}`, payload);
        toast('Bank updated.', 'success');
      } else {
        await api.post('/api/banks', payload);
        toast('Bank added.', 'success');
      }
      closeModal();
      renderBankTable();
    } catch (e) { toast(e.message, 'error'); }
  });
}

function confirmAction(title, message, onConfirm) {
  openModal(title, `<p>${message}</p>`, `
    <button class="btn btn-ghost" id="cancelConfirm">Cancel</button>
    <button class="btn btn-danger" id="okConfirm">Confirm</button>
  `);
  document.getElementById('cancelConfirm').addEventListener('click', closeModal);
  document.getElementById('okConfirm').addEventListener('click', async () => {
    try { await onConfirm(); } catch (e) { toast(e.message, 'error'); }
  });
}

async function openDeleteRequestModal(entityType, entityId, label) {
  // The picker only offers reviewers with approver rights (plus master).
  let reviewers = [];
  try {
    ({ reviewers } = await api.get('/api/delete-requests/reviewers'));
  } catch (e) { reviewers = []; }
  const reviewerOptions = reviewers
    .map(u => `<option value="${u.id}">${esc(u.full_name || u.username)}</option>`)
    .join('');
  openModal('Request deletion', `
    <p class="small muted">Choose who should review and delete this item. Nothing is deleted yet.</p>
    <form id="delReqForm">
      <div class="field"><label>Item</label><input type="text" value="${esc(label)}" disabled /></div>
      ${reviewers.length ? `<div class="field"><label>Send to *</label><select name="assigned_to" required>${reviewerOptions}</select></div>` : ''}
      <div class="field"><label>Reason *</label><textarea name="reason" required maxlength="1000" placeholder="Why should this be deleted?"></textarea></div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="sendBtn">Send request</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('sendBtn').addEventListener('click', async () => {
    const form = document.getElementById('delReqForm');
    if (!form.reportValidity()) return;
    const reason = form.reason.value;
    const assigned_to = form.assigned_to ? Number(form.assigned_to.value) : undefined;
    const reviewerName = form.assigned_to ? form.assigned_to.selectedOptions[0].textContent : 'master';
    try {
      await api.post('/api/delete-requests', { entity_type: entityType, entity_id: entityId, reason, assigned_to });
      toast(`Delete request sent to ${reviewerName}.`, 'success');
      closeModal();
      refreshPendingBadge();
      router();
    } catch (e) { toast(e.message, 'error'); }
  });
}

/* ================================================================
   REPORTS
   ================================================================ */

let reportPageState = { page: 1, pageSize: loadPageSize('report', 10) };
let reportListCache = [];
// Full, unfiltered set of reports as loaded when the page opened - used
// only to work out which financial years exist for a given bank (see
// refreshReportFyFilterOptions), not for display.
let allReportsForFyLookup = [];

// A bank that has been running for more than one financial year lives in the
// banks table as several rows with the same name but different ids/years.
// Bank dropdowns only list banks whose audit has been scheduled (any status
// other than "Not scheduled"/pending: schedule, ongoing or done), so a report
// can be added as soon as the audit is scheduled. Audit report types are NOT
// required here: a bank can be scheduled before its types are picked, and it
// must still be selectable in the Add report form. Collapse the remaining
// rows by name, keeping the first eligible row's id as the option value.
function auditableBanks() {
  const seen = new Set();
  return BANKS_CACHE.filter(b => {
    const key = String(b.name || '').trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    if (!b.status || b.status === 'pending') return false;
    seen.add(key);
    return true;
  });
}

// The normalised name of the bank picked in the report-data filter (or ''
// for "All banks"). Reports are matched against this rather than a single
// bank id, so picking a bank still shows its reports from every year.
function selectedReportBankName() {
  const bankSel = document.getElementById('reportBankFilter');
  if (!bankSel || !bankSel.value) return '';
  const bank = BANKS_CACHE.find(b => String(b.id) === String(bankSel.value));
  return bank ? String(bank.name || '').trim().toLowerCase() : '';
}

async function viewReports() {
  const [{ reports }, { banks }] = await Promise.all([
    api.get('/api/reports'),
    api.get('/api/banks')
  ]);
  BANKS_CACHE = banks;
  reportListCache = reports;
  allReportsForFyLookup = reports;

  content.innerHTML = `
    <div class="panel panel-fill">
      <div class="panel-head">
        <h2>Audit reports</h2>
        <div class="panel-toolbar">
          <select id="reportStatusFilter">
            <option value="">All status</option>
            <option value="draft">Draft</option>
            <option value="submitted">Submitted</option>
            <option value="checked">Checked</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="closed">Closed</option>
          </select>
          <input type="text" id="reportSearch" placeholder="Search title or bank…" />
          <select id="reportBankFilter">
            <option value="">All banks</option>
            ${auditableBanks().map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('')}
          </select>
          <select id="reportFyFilter">
            ${fyOptionsHtml('', true)}
          </select>
          <button class="btn btn-primary btn-sm" id="addReportBtn">+ Add report</button>
        </div>
      </div>
      <div class="panel-body" style="padding:0;">
        <div id="reportsTableWrap"></div>
      </div>
    </div>
  `;

  document.getElementById('addReportBtn').addEventListener('click', () => openReportFormModal());
  document.getElementById('reportStatusFilter').addEventListener('change', () => fetchReports());
  document.getElementById('reportFyFilter').addEventListener('change', () => fetchReports());
  document.getElementById('reportBankFilter').addEventListener('change', () => {
    refreshReportFyFilterOptions();
    fetchReports();
  });
  document.getElementById('reportSearch').addEventListener('input', debounce(() => {
    reportPageState.page = 1;
    renderReportTablePage();
  }, 250));

  // Restore what the user was looking at last time (filters, page, sort)
  // so the list opens exactly as they left it after a re-login.
  reportPageState = { page: 1, pageSize: loadPageSize('report', 10) };
  applySavedFilters('report');
  refreshReportFyFilterOptions();
  const savedReportSort = LAST_STATE.sorts.report;
  if (savedReportSort) reportSortState = { key: savedReportSort.key || null, dir: savedReportSort.dir || 'asc' };
  if (LAST_STATE.pages.report) reportPageState.page = LAST_STATE.pages.report;
  fetchReports(false);
}

// When a specific bank is picked in the Report data filters and that bank
// has reports spread across more than one financial year (its FY was
// changed at some point, or individual reports were moved - see
// openReportEditModal), narrow the F.Y. dropdown to just the years that
// actually exist for that bank instead of the full fixed FY range. With
// "All banks" selected, or a bank that only has one year, show the normal
// full list.
function refreshReportFyFilterOptions() {
  const bankSel = document.getElementById('reportBankFilter');
  const fySel = document.getElementById('reportFyFilter');
  if (!bankSel || !fySel) return;
  const bankId = bankSel.value;
  const currentFy = fySel.value;

  let years = null;
  const bankName = bankId ? selectedReportBankName() : '';
  if (bankName) {
    const bankReports = allReportsForFyLookup.filter(r => String(r.bank_name || '').trim().toLowerCase() === bankName);
    const distinctYears = [...new Set(bankReports.map(r => r.financial_year).filter(Boolean))]
      .sort((a, b) => b.localeCompare(a));
    if (distinctYears.length > 1) years = distinctYears;
  }

  if (years) {
    fySel.innerHTML = `<option value="">All financial years for this bank</option>` +
      years.map(y => `<option value="${esc(y)}" ${y === currentFy ? 'selected' : ''}>F.Y. ${esc(y)}</option>`).join('');
  } else {
    fySel.innerHTML = fyOptionsHtml(currentFy, true);
  }
}

// Hits the API. resetPage=false keeps the user on their current page for a
// plain data refresh after an edit/add/delete (see fetchBanks() above for
// the same pattern). Pagination clicks call renderReportTablePage()
// directly instead, reusing the already-fetched list with no refetch.
async function fetchReports(resetPage = true) {
  const status = document.getElementById('reportStatusFilter').value;
  const fy = document.getElementById('reportFyFilter').value;
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (fy) params.set('fy', fy);
  const { reports } = await api.get('/api/reports?' + params.toString());
  reportListCache = reports;
  if (resetPage) reportPageState.page = 1;
  renderReportTablePage();
}

// Kept for backwards-compat with call sites that just want "refresh the
// report list after a mutation" - stays on the current page.
async function renderReportTable() {
  await fetchReports(false);
}

let reportSortState = { key: null, dir: 'asc' };

function renderReportTablePage() {
  rememberListState('report', reportPageState, reportSortState);
  const wrap = document.getElementById('reportsTableWrap');
  const searchEl = document.getElementById('reportSearch');
  const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
  const bankName = selectedReportBankName();
  let filtered = bankName
    ? reportListCache.filter(r => String(r.bank_name || '').trim().toLowerCase() === bankName)
    : reportListCache;
  if (q) {
    filtered = filtered.filter(r => r.title.toLowerCase().includes(q) || r.bank_name.toLowerCase().includes(q));
  }
  const sorted = sortRows(filtered, reportSortState);
  const total = sorted.length;

  if (total === 0) {
    wrap.innerHTML = emptyState('No reports found.');
    return;
  }

  const totalPages = Math.max(1, Math.ceil(total / reportPageState.pageSize));
  if (reportPageState.page > totalPages) reportPageState.page = totalPages;
  const start = (reportPageState.page - 1) * reportPageState.pageSize;
  const pageItems = sorted.slice(start, start + reportPageState.pageSize);

  wrap.innerHTML = `
    <div class="table-scroll">
    <table>
      <thead><tr>
        ${sortableTh('Title', 'title', reportSortState)}
        ${sortableTh('Financial year', 'financial_year', reportSortState)}
        ${sortableTh('Bank', 'bank_name', reportSortState)}
        ${sortableTh('Type', 'report_type', reportSortState)}
        ${sortableTh('Status', 'status', reportSortState)}
        ${sortableTh('Updated', 'updated_at', reportSortState)}
      </tr></thead>
      <tbody>
        ${pageItems.map(r => `
          <tr class="bank-row" data-open="${r.id}" style="cursor:pointer;">
            <td><strong>${esc(r.title)}</strong></td>
            <td class="mono small">${r.financial_year ? 'F.Y. ' + esc(r.financial_year) : '—'}</td>
            <td>${esc(r.bank_name)}</td>
            <td class="small muted">${esc(r.report_type || '—')}</td>
            <td>${pill(r.status)}</td>
            <td class="mono">${fmtDateTime(r.updated_at)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    </div>
    ${paginationBar(total, reportPageState, 'report')}
  `;

  wrap.querySelectorAll('[data-open]').forEach(row => row.addEventListener('click', () => {
    openReportDetail(row.dataset.open);
  }));
  wireSortableHeaders(wrap, reportSortState, renderReportTablePage);
  wirePagination('report', reportPageState, total, renderReportTablePage);
}

const REPORT_TYPES = ['VAPT', 'IS', 'SAR', 'GAP', 'Mobile App', 'Website'];

// Report / audit type picker: a normal themed dropdown (same look as the
// financial-year select) with an "Other" entry at the end that reveals a
// text box for a custom type. A stored value that isn't one of the
// standard types (e.g. an older free-typed one) opens as "Other" with the
// text filled in, so nothing is lost on edit.
const OTHER_TYPE = '__other__';
// The <option>s for a type choice select, scoped to whichever list of
// types is currently allowed (the full REPORT_TYPES list by default, or -
// once a bank is picked in the Add report form - just that bank's own
// selected audit report types, see scopeReportTypeToBank below).
function typeChoiceOptionsHtml(allowedTypes, current, lower) {
  const cur = (current || '').trim();
  const isOther = !!cur && !allowedTypes.includes(cur);
  return `
    <option value="">Select ${lower}…</option>
    ${allowedTypes.map(t => `<option value="${esc(t)}" ${t === cur ? 'selected' : ''}>${esc(t)}</option>`).join('')}
    <option value="${OTHER_TYPE}" ${isOther ? 'selected' : ''}>Other…</option>
  `;
}
function typeFieldHtml(fieldName, current, label, allowedTypes) {
  const cur = (current || '').trim();
  const isOther = !!cur && !(allowedTypes || REPORT_TYPES).includes(cur);
  const lower = label.toLowerCase();
  return `
    <div class="field">
      <label>${label}</label>
      <select name="${fieldName}__choice" data-type-choice="${fieldName}">
        ${typeChoiceOptionsHtml(allowedTypes || REPORT_TYPES, current, lower)}
      </select>
      <input type="text" name="${fieldName}__other" data-type-other="${fieldName}" placeholder="Type the ${lower}" value="${isOther ? esc(cur) : ''}" autocomplete="off" style="margin-top:8px;${isOther ? '' : 'display:none;'}" />
    </div>`;
}
function wireTypeField(form, fieldName) {
  const sel = form.querySelector(`[data-type-choice="${fieldName}"]`);
  const other = form.querySelector(`[data-type-other="${fieldName}"]`);
  sel.addEventListener('change', () => {
    const show = sel.value === OTHER_TYPE;
    other.style.display = show ? '' : 'none';
    if (show) other.focus();
  });
}
// Folds the two form controls back into a single payload[fieldName].
// Returns false (after showing a message) if "Other" was picked but left blank.
function collectTypeField(payload, fieldName, label) {
  const choice = payload[fieldName + '__choice'];
  const other = (payload[fieldName + '__other'] || '').trim();
  delete payload[fieldName + '__choice'];
  delete payload[fieldName + '__other'];
  if (choice === OTHER_TYPE) {
    if (!other) { toast(`Type the ${label.toLowerCase()} for "Other".`, 'error'); return false; }
    payload[fieldName] = other;
  } else {
    payload[fieldName] = choice || '';
  }
  return true;
}

// The audit-scheduled bank rows (one per financial year) sharing the given
// name. Rows that are "Not scheduled" don't count as years this bank can be
// reported for.
function bankRecordsForName(name) {
  const key = String(name || '').trim().toLowerCase();
  return auditableBanks().filter(b => String(b.name || '').trim().toLowerCase() === key);
}

// Every year a bank is associated with: the years of its own rows plus any
// year its existing reports are filed under. This is what lets a single
// bank entry offer all of its years in the Add report form.
function yearsForBankName(name) {
  const key = String(name || '').trim().toLowerCase();
  const recordYears = bankRecordsForName(name).map(b => b.financial_year);
  const reportYears = allReportsForFyLookup
    .filter(r => String(r.bank_name || '').trim().toLowerCase() === key)
    .map(r => r.financial_year);
  return [...new Set(recordYears.concat(reportYears).filter(Boolean))].sort((a, b) => b.localeCompare(a));
}

// Which bank row a new report for this name + year belongs to (the row for
// that year, with the first matching row as a fallback for unmatched years).
function bankIdForBankYear(name, year) {
  const records = bankRecordsForName(name);
  const match = records.find(b => b.financial_year === year);
  return match ? match.id : (records[0] || {}).id;
}

function openReportFormModal() {
  openModal('Add report', `
    <form id="reportForm">
      <div class="field">
        <label>Bank *</label>
        <select name="bank_id" id="reportFormBank" required>
          <option value="">Select a bank…</option>
          ${auditableBanks().map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('')}
        </select>
      </div>
      <div class="field"><label>Report title *</label><input type="text" name="title" required maxlength="200" /></div>
      ${typeFieldHtml('report_type', '', 'Report type')}
      <div class="field">
        <label>Financial year *</label>
        <select name="financial_year" id="reportFormFy" required disabled><option value="">Select a bank first…</option></select>
        <span class="small muted" id="reportFormFyHint" style="display:none;">This bank has reports in more than one financial year - pick the right one.</span>
      </div>
      <div class="field"><label>Description</label><textarea name="description" maxlength="4000"></textarea></div>
      <div class="field">
        <label>Files</label>
        ${fileUploadHtml('reportFilesInput', 'files', { multiple: true })}
        <span class="small muted">Optional - pick multiple files from your drive/computer at once (or drag &amp; drop them). They are uploaded straight to this report when you click “Add report”, no need to open the report afterwards.</span>
      </div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">Add report</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  wireFileUpload('reportFilesInput');

  // The F.Y. field offers every year this bank is associated with, from all
  // of its bank rows and their reports - never the full fixed F.Y. range.
  // The report type choices then follow the selected year, so a year that
  // already has "GAP Follow-Up Audit" reports offers that type.
  const form = document.getElementById('reportForm');
  const bankSelect = document.getElementById('reportFormBank');
  const fySelect = document.getElementById('reportFormFy');
  const fyHint = document.getElementById('reportFormFyHint');
  wireTypeField(form, 'report_type');
  const typeSelect = form.querySelector('[data-type-choice="report_type"]');
  const typeOther = form.querySelector('[data-type-other="report_type"]');
  const selectedBank = () => BANKS_CACHE.find(b => String(b.id) === String(bankSelect.value)) || null;
  const selectedBankName = () => (selectedBank() || {}).name || '';
  // The report type choices follow the bank, not its reports: only the
  // audit report types picked for this bank in Bank master are offered
  // (e.g. VAPT, IS, Website), while "Other…" always stays available so a
  // one-off extra type can still be typed in. A bank with no types set
  // falls back to the full standard list.
  const refreshTypeOptions = () => {
    const name = selectedBankName();
    const current = typeSelect.value;
    // Match the exact bank row this report will be filed under (name + the
    // chosen year, same lookup the save below uses), so its audit report
    // types are the ones that apply.
    const reportBankId = name ? bankIdForBankYear(name, fySelect.value) : null;
    const bank = (reportBankId && BANKS_CACHE.find(b => String(b.id) === String(reportBankId))) || selectedBank();
    let allowed = REPORT_TYPES;
    if (bank) {
      const bankTypes = String(bank.audit_report_types || '').split(',').map(t => t.trim()).filter(Boolean);
      if (bankTypes.length) allowed = bankTypes;
    }
    typeSelect.innerHTML = typeChoiceOptionsHtml(allowed, '', 'report type');
    typeOther.style.display = 'none';
    typeOther.value = '';
    if (current && allowed.includes(current)) typeSelect.value = current;
  };
  bankSelect.addEventListener('change', () => {
    const name = selectedBankName();
    if (!name) {
      fySelect.disabled = true;
      fySelect.innerHTML = '<option value="">Select a bank first…</option>';
      fyHint.style.display = 'none';
      refreshTypeOptions();
      return;
    }
    const years = yearsForBankName(name);
    fySelect.disabled = false;
    fySelect.innerHTML = years.map(y => `<option value="${y}">F.Y. ${y}</option>`).join('');
    if (years.length === 1) fySelect.value = years[0];
    fyHint.style.display = years.length > 1 ? 'inline' : 'none';
    refreshTypeOptions();
  });
  fySelect.addEventListener('change', refreshTypeOptions);

  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('reportForm');
    if (!form.reportValidity()) return;
    const payload = Object.fromEntries(new FormData(form).entries());
    if (!collectTypeField(payload, 'report_type', 'Report type')) return;
    const chosenBankId = bankIdForBankYear(selectedBankName(), payload.financial_year);
    if (chosenBankId) payload.bank_id = chosenBankId;
    const files = Array.from((document.getElementById('reportFilesInput') || {}).files || []);
    const saveBtn = document.getElementById('saveBtn');
    saveBtn.disabled = true;
    saveBtn.textContent = files.length ? `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…` : 'Adding…';
    try {
      if (files.length) {
        // One multipart request: report fields + every selected file
        // together, so the report and its attachments are created in a
        // single "Add report" action (see POST /with-files in reports.js).
        const fd = new FormData();
        // Build from the resolved payload (not FormData(form)) so the
        // raw type-field helper inputs and the file input itself don't
        // leak in - report_type is already resolved in payload.
        Object.entries(payload).forEach(([k, v]) => {
          if (k === 'files') return;
          fd.append(k, v == null ? '' : String(v));
        });
        files.forEach(f => fd.append('files', f));
        await api.upload('/api/reports/with-files', fd);
        toast(`Report added with ${files.length} file${files.length === 1 ? '' : 's'} uploaded.`, 'success');
      } else {
        await api.post('/api/reports', payload);
        toast('Report added.', 'success');
      }
      closeModal();
      renderReportTable();
    } catch (e) {
      toast(e.message, 'error');
      saveBtn.disabled = false;
      saveBtn.textContent = 'Add report';
    }
  });
}

const STATUS_FLOW = ['draft', 'submitted', 'checked', 'approved', 'rejected', 'closed'];
const ROLE_STATUS_PERMISSIONS = {
  maker: ['draft', 'submitted'],
  checker: ['checked'],
  approver: ['approved', 'rejected', 'closed']
};

// Who may set which report statuses - shared by the report detail modal and
// the attachment preview's "Review & update status" panel so both always
// offer exactly the same options as the server would accept:
//   - master: any status
//   - Level-1 bank reports: any signed-in user, any status (mirrors server)
//   - otherwise: the union of the user's maker/checker/approver permissions
function reportStatusRights(report) {
  const myRoles = CURRENT_USER.roles || [CURRENT_USER.role];
  const myAllowedStatuses = new Set();
  myRoles.forEach(r => (ROLE_STATUS_PERMISSIONS[r] || []).forEach(s => myAllowedStatuses.add(s)));
  // Fall back to the cached bank list if the report payload ever arrives
  // without bank_code.
  const bankCode = report.bank_code || ((BANKS_CACHE.find(b => String(b.id) === String(report.bank_id)) || {}).code);
  const level1 = isLevel1Bank({ code: bankCode });
  const canSetStatus = (s) => isMaster() || level1 || myAllowedStatuses.has(s);
  return { myRoles, myAllowedStatuses, level1, canSetStatus };
}

// The status <select> + remark + Update button markup. `idPrefix` lets the
// same form exist in the report detail modal (prefix '') and in the preview
// overlay (prefix 'pv-') without duplicate element IDs.
function reportStatusFormHtml(report, rights, idPrefix) {
  const { myRoles, myAllowedStatuses, level1, canSetStatus } = rights;
  const p = idPrefix || '';
  return `
    <div class="field">
      <label>Set status</label>
      <select id="${p}statusSelect">
        ${STATUS_FLOW.map(s => `<option value="${s}" ${s === report.status ? 'selected' : ''} ${!canSetStatus(s) ? 'disabled' : ''}>${s}${!canSetStatus(s) ? ' (not permitted for your role)' : ''}</option>`).join('')}
      </select>
    </div>
    <div class="field"><label>Remark</label><textarea id="${p}statusRemark" placeholder="Optional note about this status change"></textarea></div>
    <button type="button" class="btn btn-primary btn-sm" id="${p}updateStatusBtn">Update status</button>
    ${level1 && !isMaster() ? '<p class="small muted" style="margin-top:10px;">Level-1 bank - you can set any status.</p>' : (!isMaster() && !level1 ? `<p class="small muted" style="margin-top:10px;">Your role(s) (${esc(myRoles.join(', '))}) can set: ${esc([...myAllowedStatuses].join(', ') || 'none')}</p>` : '')}
  `;
}

// Keeps the report detail modal (which can stay open underneath the preview
// overlay) in sync when the status is updated from inside the preview.
function syncReportDetailStatus(report) {
  const statusEl = document.getElementById('detailStatus');
  if (!statusEl) return; // report detail modal isn't the one currently open
  statusEl.innerHTML = pill(report.status);
  const remarkEl = document.getElementById('detailRemark');
  if (remarkEl) remarkEl.textContent = report.remark || '—';
  const updatedEl = document.getElementById('detailUpdated');
  if (updatedEl) updatedEl.textContent = fmtDateTime(report.updated_at);
  const sel = document.getElementById('statusSelect');
  if (sel) sel.value = report.status;
  const rem = document.getElementById('statusRemark');
  if (rem) rem.value = '';
}

async function openReportDetail(id) {
  const [{ report, attachments }, { logs }] = await Promise.all([
    api.get(`/api/reports/${id}`),
    api.get(`/api/logs/entity?entity_type=report&entity_id=${id}`)
  ]);
  let currentReport = report;

  const statusRights = reportStatusRights(report);

  openModal(`Report — ${report.title}`, `
    <div class="detail-grid" style="margin-bottom:16px;">
      <dt>Bank</dt><dd>${esc(report.bank_name)}</dd>
      <dt>Financial year</dt><dd>${report.financial_year ? 'F.Y. ' + esc(report.financial_year) : '—'}</dd>
      <dt>Type</dt><dd>${esc(report.report_type || '—')}</dd>
      <dt>Status</dt><dd id="detailStatus">${pill(report.status)}</dd>
      <dt>Description</dt><dd>${esc(report.description || '—')}</dd>
      <dt>Remark</dt><dd id="detailRemark">${esc(report.remark || '—')}</dd>
      <dt>Updated</dt><dd class="mono" id="detailUpdated">${fmtDateTime(report.updated_at)}</dd>
    </div>

    <div class="tabs-inline">
      <div class="tab-inline active" data-tab="status">Update status</div>
      <div class="tab-inline" data-tab="attachments">Attachments (${attachments.length})</div>
      <div class="tab-inline" data-tab="activity">Activity (${logs.length})</div>
    </div>

    <div id="tabStatus">
      ${reportStatusFormHtml(report, statusRights, '')}
    </div>

    <div id="tabAttachments" style="display:none;">
      <form id="uploadForm" style="margin-bottom:14px;">
        ${fileUploadHtml('fileInput', 'files', { multiple: true, actionHtml: '<button class="btn btn-primary btn-sm" type="submit">Upload</button>' })}
      </form>
      <div id="attachmentsList">
        ${attachments.length === 0 ? '<p class="small muted">No attachments yet.</p>' : attachments.map(a => `
          <div class="attachment-row">
            <div>
              <div>${esc(a.original_name)}</div>
              <div class="small muted">${(a.filesize / 1024).toFixed(1)} KB · uploaded by ${esc(a.uploaded_by_name)} · ${fmtDateTime(a.uploaded_at)} · ${esc(attachmentPreviewLabel(a, attachmentPreviewKind(a)))}</div>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-primary btn-sm" data-preview-att="${a.id}">Preview</button>
              <a class="btn btn-ghost btn-sm" href="/api/reports/attachments/${a.id}/download">Download</a>
              ${isMaster()
                ? `<button class="btn btn-danger btn-sm" data-del-att="${a.id}">Delete</button>`
                : `<button class="btn btn-ghost btn-sm" data-req-del-att="${a.id}" data-label="${esc(a.original_name)}">Request delete</button>`}
            </div>
          </div>
        `).join('')}
      </div>
    </div>

    <div id="tabActivity" style="display:none;">
      <div class="scroll-panel">${renderEntityLogList(logs)}</div>
    </div>
  `, `
    <button class="btn btn-ghost" id="editBtn">Edit details</button>
    ${isMaster()
      ? `<button class="btn btn-danger" id="deleteReportBtn">Delete report</button>`
      : `<button class="btn btn-ghost" id="reqDeleteReportBtn">Request delete</button>`}
    <button class="btn btn-primary" id="closeBtn">Close</button>
  `);

  wireFileUpload('fileInput');
  // tabs
  document.querySelectorAll('.tab-inline').forEach(t => t.addEventListener('click', () => {
    document.querySelectorAll('.tab-inline').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    document.getElementById('tabStatus').style.display = t.dataset.tab === 'status' ? 'block' : 'none';
    document.getElementById('tabAttachments').style.display = t.dataset.tab === 'attachments' ? 'block' : 'none';
    document.getElementById('tabActivity').style.display = t.dataset.tab === 'activity' ? 'block' : 'none';
  }));

  document.getElementById('closeBtn').addEventListener('click', closeModal);

  document.getElementById('updateStatusBtn').addEventListener('click', async () => {
    const status = document.getElementById('statusSelect').value;
    const remark = document.getElementById('statusRemark').value;
    try {
      await api.put(`/api/reports/${id}/status`, { status, remark });
      toast('Report status updated.', 'success');
      closeModal();
      renderReportTable();
    } catch (e) { toast(e.message, 'error'); }
  });

  document.getElementById('editBtn').addEventListener('click', () => {
    closeModal();
    openReportEditModal(report);
  });

  const uploadForm = document.getElementById('uploadForm');
  uploadForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const files = Array.from(document.getElementById('fileInput').files || []);
    if (!files.length) return;
    const fd = new FormData();
    files.forEach(f => fd.append('files', f));
    try {
      await api.upload(`/api/reports/${id}/attachments`, fd);
      toast(files.length === 1 ? 'Attachment uploaded.' : `${files.length} attachments uploaded.`, 'success');
      closeModal();
      openReportDetail(id);
    } catch (e) { toast(e.message, 'error'); }
  });

  // Preview a document in place (no download needed): the report detail
  // modal stays open underneath the preview overlay, and status changes
  // made from inside the preview update this modal's details immediately.
  modalRoot.querySelectorAll('[data-preview-att]').forEach(btn => btn.addEventListener('click', () => {
    openAttachmentPreview({
      report: currentReport,
      attachments,
      attachmentId: Number(btn.dataset.previewAtt),
      base: '/api/reports/attachments',
      onStatusChange: (updated) => {
        currentReport = updated;
        syncReportDetailStatus(updated);
      },
      onClose: (statusChanged) => {
        // Refresh the detail modal after a review so the Activity tab shows
        // the new status-change / preview entries; with no change it stays
        // exactly where the user left it.
        if (statusChanged) openReportDetail(id);
      }
    });
  }));

  modalRoot.querySelectorAll('[data-del-att]').forEach(btn => btn.addEventListener('click', () => {
    confirmAction('Delete attachment', 'This file will be permanently deleted. Continue?', async () => {
      await api.del(`/api/reports/attachments/${btn.dataset.delAtt}`);
      toast('Attachment deleted.', 'success');
      openReportDetail(id);
    });
  }));
  modalRoot.querySelectorAll('[data-req-del-att]').forEach(btn => btn.addEventListener('click', () => {
    openDeleteRequestModal('attachment', btn.dataset.reqDelAtt, btn.dataset.label);
  }));

  const deleteBtn = document.getElementById('deleteReportBtn');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', () => {
      confirmAction('Delete report', 'This permanently deletes the report and its attachments. Continue?', async () => {
        await api.del(`/api/reports/${id}`);
        toast('Report deleted.', 'success');
        closeModal();
        renderReportTable();
      });
    });
  }
  const reqDeleteBtn = document.getElementById('reqDeleteReportBtn');
  if (reqDeleteBtn) {
    reqDeleteBtn.addEventListener('click', () => {
      closeModal();
      openDeleteRequestModal('report', id, report.title);
    });
  }
}

function openReportEditModal(report) {
  openModal('Edit report', `
    <form id="editReportForm">
      <div class="field"><label>Title *</label><input type="text" name="title" required maxlength="200" value="${esc(report.title)}" /></div>
      <div class="field">
        <label>Financial year *</label>
        <select name="financial_year" required>${fyOptionsHtml(report.financial_year, false)}</select>
        <span class="small muted">Changing this moves the report to a different year independent of the bank's current year.</span>
      </div>
      ${typeFieldHtml('report_type', report.report_type, 'Report type')}
      <div class="field"><label>Description</label><textarea name="description" maxlength="4000">${esc(report.description)}</textarea></div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">Save changes</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  wireTypeField(document.getElementById('editReportForm'), 'report_type');
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('editReportForm');
    if (!form.reportValidity()) return;
    const payload = Object.fromEntries(new FormData(form).entries());
    if (!collectTypeField(payload, 'report_type', 'Report type')) return;
    try {
      await api.put(`/api/reports/${report.id}`, payload);
      toast('Report updated.', 'success');
      closeModal();
      renderReportTable();
    } catch (e) { toast(e.message, 'error'); }
  });
}

/* ================================================================
   ATTACHMENT PREVIEW (in-app viewer - shown in the uploaded format)
   ================================================================
   Report attachments (and PO documents) open in a full-screen preview
   overlay instead of forcing a download. Each file is rendered with the
   viewer that matches what was uploaded:
     PDF    -> browser's built-in PDF viewer (iframe on a blob: URL)
     image  -> the image itself, scaled to fit
     text   -> monospaced text paper view (TXT / CSV)
     DOCX   -> Word-style paginated rendering (docx-preview + JSZip)
     XLSX   -> spreadsheet grid with sheet tabs (SheetJS)
   Office files are converted to PDF by the server when it has a converter
   (Microsoft Office or LibreOffice), so they are shown exactly in their
   original layout (that also covers legacy .doc/.xls and .ppt/.pptx). When
   conversion is unavailable, DOCX/XLSX fall back to the viewers above.
   Anything else (ZIP/RAR/7Z, ...) gets a clear notice with a Download button
   rather than a misleading rendering.
   For reports, the side panel shows the report's current details and the
   same role-aware "Update status" form as the report detail modal, so the
   user can review the document and move the report through the workflow
   (within their rights) without leaving the preview. */

// Mirrors lib/previewTypes.js - only used as a fallback when an attachment
// payload arrives without preview_kind.
const PREVIEW_EXT_KINDS = {
  pdf: 'pdf',
  jpg: 'image', jpeg: 'image', png: 'image', gif: 'image', webp: 'image', bmp: 'image', svg: 'image',
  txt: 'text', csv: 'text',
  docx: 'docx',
  xlsx: 'xlsx',
  doc: 'office', xls: 'xlsx', ppt: 'office', pptx: 'office'
};
const PREVIEW_KIND_LABELS = {
  pdf: 'PDF document',
  image: 'Image',
  text: 'Text file',
  docx: 'Word document (DOCX)',
  xlsx: 'Excel workbook (XLSX)',
  office: 'Office document'
};
const PREVIEW_TEXT_MAX_BYTES = 2 * 1024 * 1024;
const XLSX_PREVIEW_MAX_ROWS = 500;
const XLSX_PREVIEW_MAX_COLS = 60;

// Zoom controls in the preview topbar. PDF is left out on purpose: the
// browser's built-in PDF viewer already brings its own zoom toolbar. The
// other viewers are plain DOM (docx-preview pages, SheetJS grid, text,
// image) with no controls of their own, so the preview provides them.
const PREVIEW_ZOOM_MIN_PCT = 50;
const PREVIEW_ZOOM_MAX_PCT = 300;
const PREVIEW_ZOOM_STEP_PCT = 10;
const PREVIEW_ZOOM_KINDS = new Set(['docx', 'xlsx', 'text', 'image']);

function attachmentExt(a) {
  const m = String((a && a.original_name) || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
}
function attachmentPreviewKind(a) {
  if (a && a.preview_kind !== undefined) return a.preview_kind;
  return PREVIEW_EXT_KINDS[attachmentExt(a)] || null;
}
function attachmentPreviewLabel(a, kind) {
  if (a && a.preview_label) return a.preview_label;
  return PREVIEW_KIND_LABELS[kind] || (attachmentExt(a) ? attachmentExt(a).toUpperCase() + ' file' : 'File');
}
function attachmentBadgeText(a, kind) {
  return (attachmentExt(a) || kind || 'file').toUpperCase().slice(0, 5);
}

const loadedPreviewScripts = {};
function loadPreviewScript(src) {
  if (!loadedPreviewScripts[src]) {
    loadedPreviewScripts[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => {
        delete loadedPreviewScripts[src];
        s.remove();
        reject(new Error('Could not load the document viewer. Check your connection and try again, or download the file.'));
      };
      document.head.appendChild(s);
    });
  }
  return loadedPreviewScripts[src];
}

let previewState = null;

function openAttachmentPreview(config) {
  if (previewState) closeAttachmentPreview(false);
  const attachments = (config.attachments || []).slice();
  let startId = config.attachmentId != null ? Number(config.attachmentId) : null;
  if (!attachments.some(a => Number(a.id) === startId)) startId = attachments.length ? Number(attachments[0].id) : null;

  const state = {
    report: config.report || null,
    attachments,
    currentId: startId,
    base: config.base,
    onStatusChange: config.onStatusChange || null,
    onClose: config.onClose || null,
    objectUrl: null,
    loadToken: 0,
    statusChanged: false,
    zoomPercent: 100,
    zoomKind: null,
    imageUpscale: false,
    lastFocus: document.activeElement,
    onKeyDown: null,
    previewCleanups: []
  };
  previewState = state;

  const overlay = document.createElement('div');
  overlay.className = 'preview-overlay';
  overlay.id = 'previewOverlay';
  overlay.innerHTML = `
    <div class="preview-shell" role="dialog" aria-modal="true" aria-label="Attachment preview">
      <div class="preview-topbar">
        <div class="preview-title-wrap">
          <span class="preview-filebadge" id="pvFileBadge">FILE</span>
          <div class="preview-title-text">
            <div class="preview-filename" id="pvFileName"></div>
            <div class="preview-subtitle" id="pvFileSub"></div>
          </div>
        </div>
        <div class="preview-topbar-actions">
          <div class="preview-zoom" id="pvZoom" role="group" aria-label="Zoom" hidden>
            <button type="button" class="preview-zoom-btn" id="pvZoomOutBtn" aria-label="Zoom out" title="Zoom out">&minus;</button>
            <button type="button" class="preview-zoom-level" id="pvZoomResetBtn" aria-label="Zoom level" title="Click to reset to 100%">100%</button>
            <button type="button" class="preview-zoom-btn" id="pvZoomInBtn" aria-label="Zoom in" title="Zoom in">+</button>
          </div>
          <a class="btn btn-ghost btn-sm" id="pvDownloadBtn" href="#">Download</a>
          <button class="btn btn-primary btn-sm" id="pvCloseBtn" type="button">${state.report ? 'Back to report' : 'Close'}</button>
        </div>
      </div>
      <div class="preview-body">
        <div class="preview-main">
          <div class="preview-stage" id="pvStage"></div>
        </div>
        <aside class="preview-side">
          ${state.report ? `
            <div class="preview-side-section">
              <div class="preview-side-title">Report</div>
              <div class="pv-report-title" id="pvReportTitle"></div>
              <div class="detail-grid pv-detail-grid">
                <dt>Bank</dt><dd id="pvReportBank"></dd>
                <dt>Type</dt><dd id="pvReportType"></dd>
                <dt>Financial year</dt><dd id="pvReportFy"></dd>
                <dt>Status</dt><dd id="pvReportStatus"></dd>
                <dt>Remark</dt><dd id="pvReportRemark"></dd>
                <dt>Updated</dt><dd class="mono" id="pvReportUpdated"></dd>
              </div>
            </div>
            <div class="preview-side-section">
              <div class="preview-side-title">Review &amp; update status</div>
              <div id="pvStatusForm"></div>
            </div>
          ` : `
            <div class="preview-side-section">
              <div class="preview-side-title">${esc(config.sideTitle || 'Document')}</div>
              <div class="pv-report-title" id="pvReportTitle"></div>
              <div class="small muted" id="pvReportSub"></div>
              <p class="small muted" style="margin:8px 0 0;">Previewed in its uploaded format. Use Download to save a copy.</p>
            </div>
          `}
          <div class="preview-side-section">
            <div class="preview-side-title">${esc(config.listTitle || (state.report ? 'Files in this report' : 'Files'))} (${attachments.length})</div>
            <div id="pvAttList" class="pv-att-list"></div>
          </div>
        </aside>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  overlay.querySelector('#pvCloseBtn').addEventListener('click', () => closeAttachmentPreview(true));
  overlay.querySelector('#pvZoomOutBtn').addEventListener('click', () => stepPreviewZoom(-PREVIEW_ZOOM_STEP_PCT));
  overlay.querySelector('#pvZoomInBtn').addEventListener('click', () => stepPreviewZoom(PREVIEW_ZOOM_STEP_PCT));
  overlay.querySelector('#pvZoomResetBtn').addEventListener('click', () => setPreviewZoom(100));
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeAttachmentPreview(true); });
  state.onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeAttachmentPreview(true);
    }
  };
  window.addEventListener('keydown', state.onKeyDown);

  if (state.report) {
    renderPreviewReportPanel();
  } else {
    const t = document.getElementById('pvReportTitle');
    const sub = document.getElementById('pvReportSub');
    if (t) t.textContent = config.heading || '';
    if (sub) sub.textContent = config.subheading || '';
  }
  renderPreviewAttachmentList();
  overlay.querySelector('#pvCloseBtn').focus();
  if (state.currentId != null) loadPreviewAttachment(state.currentId);
}

function closeAttachmentPreview(triggerCallback = true) {
  const state = previewState;
  if (!state) return;
  previewState = null;
  state.loadToken++;
  if (state.objectUrl) {
    try { URL.revokeObjectURL(state.objectUrl); } catch (e) { /* ignore */ }
    state.objectUrl = null;
  }
  if (state.onKeyDown) window.removeEventListener('keydown', state.onKeyDown);
  clearPreviewCleanups(state);
  const overlay = document.getElementById('previewOverlay');
  if (overlay) overlay.remove();
  if (triggerCallback && typeof state.onClose === 'function') {
    try { state.onClose(state.statusChanged, state.report); } catch (e) { /* ignore */ }
  }
  if (state.lastFocus && typeof state.lastFocus.focus === 'function' && document.contains(state.lastFocus)) {
    try { state.lastFocus.focus(); } catch (e) { /* ignore */ }
  }
}

function setPreviewZoom(percent) {
  const state = previewState;
  if (!state) return;
  state.zoomPercent = Math.max(PREVIEW_ZOOM_MIN_PCT, Math.min(PREVIEW_ZOOM_MAX_PCT, Math.round(percent)));
  applyPreviewZoom();
}

function stepPreviewZoom(delta) {
  const state = previewState;
  if (!state) return;
  setPreviewZoom((state.zoomPercent || 100) + delta);
}

// Reflects the current zoom into the topbar controls and the --pv-zoom CSS
// variable on the stage. Each viewer's CSS consumes that variable (docx
// pages, SheetJS table, text font-size, image wrapper), so the zoom also
// carries over when switching spreadsheet sheets and needs no re-render.
// PDF is skipped - the browser's PDF viewer has its own zoom toolbar.
function applyPreviewZoom() {
  const state = previewState;
  if (!state) return;
  const pct = state.zoomPercent || 100;
  const controls = document.getElementById('pvZoom');
  if (controls) controls.hidden = !PREVIEW_ZOOM_KINDS.has(state.zoomKind);
  const outBtn = document.getElementById('pvZoomOutBtn');
  const inBtn = document.getElementById('pvZoomInBtn');
  const resetBtn = document.getElementById('pvZoomResetBtn');
  if (outBtn) outBtn.disabled = pct <= PREVIEW_ZOOM_MIN_PCT;
  if (inBtn) inBtn.disabled = pct >= PREVIEW_ZOOM_MAX_PCT;
  if (resetBtn) {
    resetBtn.textContent = pct + '%';
    resetBtn.title = pct === 100 ? 'Zoom level (100%)' : 'Reset zoom to 100%';
  }
  const stage = document.getElementById('pvStage');
  if (stage) stage.style.setProperty('--pv-zoom', String(pct / 100));
  if (state.zoomKind === 'image') layoutPreviewImage();
}

// Per-viewer teardown hooks (e.g. the XLSX preview's ResizeObserver) run when
// another file is loaded or the preview closes.
function addPreviewCleanup(fn) {
  const state = previewState;
  if (state && typeof fn === 'function') state.previewCleanups.push(fn);
}
function clearPreviewCleanups(state) {
  if (!state || !state.previewCleanups) return;
  state.previewCleanups.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
  state.previewCleanups = [];
}

// Sizes an image to fit the preview stage at 100%, then multiplies that fit
// size by the current zoom - so zooming in enlarges even a small image past
// its natural pixel size, and zooming out shrinks it below the fit size.
function layoutPreviewImage() {
  const state = previewState;
  if (!state || state.zoomKind !== 'image') return;
  const stage = document.getElementById('pvStage');
  const img = stage && stage.querySelector('.preview-image');
  if (!stage || !img || !img.naturalWidth || !img.naturalHeight) return;
  const cs = getComputedStyle(stage);
  // clientWidth/clientHeight are layout sizes: unlike getBoundingClientRect()
  // they ignore the overlay's open animation transform, so the fit computed
  // as the preview appears matches the final settled stage size.
  const availW = Math.max(1, stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
  const availH = Math.max(1, stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom));
  const fit = Math.min(state.imageUpscale ? Infinity : 1, availW / img.naturalWidth, availH / img.naturalHeight);
  const scale = fit * ((state.zoomPercent || 100) / 100);
  img.style.width = Math.max(1, Math.round(img.naturalWidth * scale)) + 'px';
  img.style.height = Math.max(1, Math.round(img.naturalHeight * scale)) + 'px';
}

function renderPreviewReportPanel() {
  const state = previewState;
  if (!state || !state.report) return;
  const report = state.report;
  const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  setText('pvReportTitle', report.title);
  setText('pvReportBank', report.bank_name || '—');
  setText('pvReportType', report.report_type || '—');
  setText('pvReportFy', report.financial_year ? 'F.Y. ' + report.financial_year : '—');
  const statusEl = document.getElementById('pvReportStatus');
  if (statusEl) statusEl.innerHTML = pill(report.status);
  setText('pvReportRemark', report.remark || '—');
  setText('pvReportUpdated', fmtDateTime(report.updated_at));

  const form = document.getElementById('pvStatusForm');
  if (!form) return;
  form.innerHTML = reportStatusFormHtml(report, reportStatusRights(report), 'pv-');
  const btn = document.getElementById('pv-updateStatusBtn');
  if (btn) btn.addEventListener('click', updatePreviewReportStatus);
}

async function updatePreviewReportStatus() {
  const state = previewState;
  if (!state || !state.report) return;
  const reportId = state.report.id;
  const sel = document.getElementById('pv-statusSelect');
  const remarkEl = document.getElementById('pv-statusRemark');
  const btn = document.getElementById('pv-updateStatusBtn');
  if (!sel || !btn) return;
  const status = sel.value;
  const remark = remarkEl ? remarkEl.value : '';
  btn.disabled = true;
  btn.textContent = 'Updating…';
  try {
    // Same endpoint the report detail modal uses - the server enforces the
    // maker/checker/approver + Level-1 + master rules, so the preview can
    // never grant more rights than the user actually has.
    await api.put(`/api/reports/${reportId}/status`, { status, remark });
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Update status';
    return;
  }

  // Refresh from the server so the pill, remark, updated time and activity
  // log match exactly what was stored; fall back to the submitted values if
  // the follow-up read fails.
  let updated = { ...state.report, status, remark: remark || state.report.remark, updated_at: new Date().toISOString() };
  let freshAttachments = null;
  try {
    const fresh = await api.get(`/api/reports/${reportId}`);
    updated = fresh.report;
    freshAttachments = fresh.attachments;
  } catch (e) { /* keep local fallback */ }
  if (previewState !== state) {
    // The preview was closed while the save was in flight, but the status
    // DID change on the server - still notify the detail modal underneath
    // so it refreshes instead of showing stale data.
    if (typeof state.onStatusChange === 'function') {
      try { state.onStatusChange(updated); } catch (e) { /* ignore */ }
    }
    if (typeof state.onClose === 'function') {
      try { state.onClose(true, updated); } catch (e) { /* ignore */ }
    }
    toast('Report status updated.', 'success');
    return;
  }
  state.report = updated;
  if (freshAttachments) state.attachments = freshAttachments;
  state.statusChanged = true;
  renderPreviewReportPanel();
  renderPreviewAttachmentList();
  toast('Report status updated.', 'success');
  if (typeof state.onStatusChange === 'function') state.onStatusChange(updated);
}

function renderPreviewAttachmentList() {
  const state = previewState;
  const list = document.getElementById('pvAttList');
  if (!state || !list) return;
  if (!state.attachments.length) {
    list.innerHTML = '<p class="small muted">No files attached.</p>';
    return;
  }
  list.innerHTML = state.attachments.map(a => {
    const kind = attachmentPreviewKind(a);
    const sub = kind ? attachmentPreviewLabel(a, kind) : 'No in-app preview — download only';
    return `
      <button type="button" class="pv-att-item ${Number(a.id) === state.currentId ? 'active' : ''}" data-pv-att="${Number(a.id)}" title="${esc(a.original_name)}">
        <span class="pv-att-ext ${kind ? '' : 'pv-att-ext-plain'}">${esc(attachmentBadgeText(a, kind))}</span>
        <span class="pv-att-meta">
          <span class="pv-att-name">${esc(a.original_name)}</span>
          <span class="pv-att-kind">${esc(sub)} · ${fmtFileSize(a.filesize)}</span>
        </span>
      </button>`;
  }).join('');
  list.querySelectorAll('[data-pv-att]').forEach(btn => btn.addEventListener('click', () => {
    const id = Number(btn.dataset.pvAtt);
    if (previewState && id !== previewState.currentId) loadPreviewAttachment(id);
  }));
}

async function loadPreviewAttachment(id, headerOnly) {
  const state = previewState;
  if (!state) return;
  const attachment = state.attachments.find(a => Number(a.id) === Number(id));
  if (!attachment) return;
  state.currentId = Number(id);

  const kind = attachmentPreviewKind(attachment);
  const label = attachmentPreviewLabel(attachment, kind);
  const badge = document.getElementById('pvFileBadge');
  const nameEl = document.getElementById('pvFileName');
  const subEl = document.getElementById('pvFileSub');
  const dl = document.getElementById('pvDownloadBtn');
  if (badge) badge.textContent = attachmentBadgeText(attachment, kind);
  if (nameEl) nameEl.textContent = attachment.original_name;
  if (subEl) subEl.textContent = `${label} · ${fmtFileSize(attachment.filesize)}${kind ? ' · shown as uploaded' : ''}`;
  if (dl) dl.setAttribute('href', `${state.base}/${Number(attachment.id)}/download`);
  document.querySelectorAll('#pvAttList [data-pv-att]').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.pvAtt) === state.currentId);
  });
  if (headerOnly) return;

  const token = ++state.loadToken;
  clearPreviewCleanups(state);
  if (state.objectUrl) {
    try { URL.revokeObjectURL(state.objectUrl); } catch (e) { /* ignore */ }
    state.objectUrl = null;
  }

  const stage = document.getElementById('pvStage');
  if (!stage) return;
  stage.className = 'preview-stage';
  // Zoom belongs to the file being viewed, so each attachment starts at 100%.
  state.zoomPercent = 100;
  state.zoomKind = kind;
  state.imageUpscale = false;
  applyPreviewZoom();
  if (!kind) {
    renderPreviewUnsupported(stage, attachment, state.base);
    return;
  }
  stage.innerHTML = '<div class="preview-loading"><span class="preview-spinner"></span> Loading preview…</div>';

  try {
    // Fetch the file and (for DOCX/XLSX) load the local viewer scripts in
    // parallel, so a slow script load doesn't delay the file request.
    const tasks = [fetch(`${state.base}/${Number(attachment.id)}/preview`)];
    if (kind === 'docx') {
      // docx-preview captures JSZip when its script executes, so it must load
      // after JSZip rather than in parallel with it.
      tasks.push(loadPreviewScript('/js/vendor/jszip.min.js').then(() => loadPreviewScript('/js/vendor/docx-preview.min.js')));
    } else if (kind === 'xlsx') {
      tasks.push(loadPreviewScript('/js/vendor/xlsx.full.min.js'), loadPreviewScript('/js/vendor/jszip.min.js'));
    }
    const results = await Promise.all(tasks);
    const res = results[0];
    if (token !== state.loadToken || previewState !== state) return;
    if (res.status === 401) {
      window.location.href = '/login?expired=1';
      return;
    }
    if (!res.ok) {
      let msg = `Preview failed (${res.status}).`;
      try { const data = await res.json(); if (data && data.error) msg = data.error; } catch (e) { /* not json */ }
      throw new Error(msg);
    }

    // Office documents are converted to PDF by the server when it can, so
    // they are shown exactly in their original layout. That (and real PDFs)
    // goes through the browser's PDF viewer, which brings its own zoom.
    const resType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (resType === 'application/pdf') {
      const blob = new Blob([await res.blob()], { type: 'application/pdf' });
      if (token !== state.loadToken || previewState !== state) return;
      const url = URL.createObjectURL(blob);
      state.objectUrl = url;
      const frame = document.createElement('iframe');
      frame.className = 'preview-frame';
      frame.title = attachment.original_name;
      frame.src = url;
      stage.className = 'preview-stage preview-stage-pdf';
      stage.replaceChildren(frame);
      state.zoomKind = 'pdf';
      applyPreviewZoom();
      if (subEl && kind !== 'pdf') subEl.textContent = `${label} · ${fmtFileSize(attachment.filesize)} · shown in original layout`;
    } else if (kind === 'image') {
      const blob = await res.blob();
      if (token !== state.loadToken || previewState !== state) return;
      const url = URL.createObjectURL(blob);
      state.objectUrl = url;
      // An SVG with only a viewBox (no absolute width/height) has no
      // intrinsic size bar Chrome's 300x150 fallback; like the browser's own
      // fit, let those scale up to the stage at 100%. Raster images and sized
      // SVGs keep their natural size when smaller than the stage.
      if (blob.type === 'image/svg+xml') {
        try {
          const svgDoc = new DOMParser().parseFromString(await blob.text(), 'image/svg+xml');
          const root = svgDoc && svgDoc.documentElement;
          if (root && root.nodeName.toLowerCase() === 'svg') {
            const abs = (v) => /^\d*\.?\d+(px|pt|pc|mm|cm|in)?$/i.test(String(v || '').trim());
            state.imageUpscale = !(abs(root.getAttribute('width')) && abs(root.getAttribute('height')));
          }
        } catch (e) { /* fall back to natural-size behaviour */ }
        if (token !== state.loadToken || previewState !== state) return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'preview-image-wrap';
      const img = document.createElement('img');
      img.className = 'preview-image';
      img.alt = attachment.original_name;
      img.style.visibility = 'hidden';
      const reveal = () => {
        if (token !== state.loadToken || previewState !== state) return;
        img.style.visibility = '';
        layoutPreviewImage();
      };
      img.addEventListener('load', reveal);
      img.addEventListener('error', () => {
        if (token === state.loadToken) renderPreviewError(stage, 'The image could not be displayed — the file may be damaged.', attachment, state.base);
      });
      img.src = url;
      wrap.appendChild(img);
      stage.className = 'preview-stage preview-stage-image';
      stage.replaceChildren(wrap);
      // Keep the fitted size in sync whenever the stage changes size (window
      // resize, side panel width changes, scrollbars appearing, ...).
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => {
          if (previewState === state && token === state.loadToken) layoutPreviewImage();
        });
        ro.observe(stage);
        addPreviewCleanup(() => ro.disconnect());
      }
      if (img.complete && img.naturalWidth) reveal();
    } else if (kind === 'text') {
      const blob = await res.blob();
      if (token !== state.loadToken || previewState !== state) return;
      const truncated = blob.size > PREVIEW_TEXT_MAX_BYTES;
      const text = await (truncated ? blob.slice(0, PREVIEW_TEXT_MAX_BYTES) : blob).text();
      if (token !== state.loadToken || previewState !== state) return;
      const pre = document.createElement('pre');
      pre.className = 'preview-text';
      pre.textContent = text || '(empty file)';
      stage.className = 'preview-stage preview-stage-text';
      stage.replaceChildren(pre);
      if (truncated) {
        const note = document.createElement('div');
        note.className = 'preview-note';
        note.textContent = 'Preview truncated at 2 MB — download the file to see the rest.';
        stage.appendChild(note);
      }
    } else if (kind === 'docx') {
      const blob = await res.blob();
      if (token !== state.loadToken || previewState !== state) return;
      if (!window.docx || typeof window.docx.renderAsync !== 'function' || !window.JSZip) {
        throw new Error('The Word document viewer is not available.');
      }
      const container = document.createElement('div');
      container.className = 'preview-docx';
      stage.className = 'preview-stage preview-stage-docx';
      stage.replaceChildren(container);
      await window.docx.renderAsync(blob, container, container, {
        className: 'docx',
        inWrapper: true,
        breakPages: true,
        ignoreWidth: false,
        ignoreHeight: false,
        // Word records where it last laid out page breaks; honoring them
        // reproduces the original pagination instead of one endless page
        // (and makes headers/footers repeat on every page like in Word).
        ignoreLastRenderedPageBreak: false,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        renderEndnotes: true,
        useBase64URL: false,
        renderComments: false,
        renderChanges: false
      });
      if (token !== state.loadToken || previewState !== state) return;
      sanitizePreviewDom(container);
      repaginateDocx(container);
      await applyDocxPageBorders(blob, container);
    } else if (kind === 'xlsx') {
      const blob = await res.blob();
      if (token !== state.loadToken || previewState !== state) return;
      if (!window.XLSX) throw new Error('The spreadsheet viewer is not available.');
      const buffer = await blob.arrayBuffer();
      if (token !== state.loadToken || previewState !== state) return;
      await renderXlsxPreview(stage, window.XLSX, buffer);
    } else {
      renderPreviewUnsupported(stage, attachment, state.base);
    }
  } catch (err) {
    if (token !== state.loadToken || previewState !== state) return;
    renderPreviewError(stage, err && err.message ? err.message : 'Preview could not be loaded.', attachment, state.base);
  }
}

// Approximates a Word page-border line with a CSS border. Word's compound
// styles (thinThickSmallGap, thickThinSmallGap, thinThickThinSmallGap, ...)
// are drawn as a double line.
function docxPageBorderCss(val, sz, color) {
  const v = String(val || 'single').toLowerCase();
  const width = Math.max(1, Math.round((parseInt(sz, 10) || 4) / 8 * 4 / 3));
  const col = !color || color === 'auto' ? '#000' : '#' + String(color).replace(/^#/, '');
  let style = 'solid';
  if (/double|thinthick|thickthin/.test(v)) style = 'double';
  else if (/dotted/.test(v)) style = 'dotted';
  else if (/dash/.test(v)) style = 'dashed';
  return `${width}px ${style} ${col}`;
}

// docx-preview only splits pages at top-level paragraphs, so page breaks Word
// recorded inside tables are dropped and one preview page can hold several
// Word pages. Re-flow the rendered content into pages by measured height,
// keeping each page's header/footer, so the pagination matches the original.
function repaginateDocx(container) {
  const sections = Array.from(container.querySelectorAll('section.docx'));
  if (sections.length < 2) return;
  const first = sections[0];
  const pageHeight = parseFloat(getComputedStyle(first).minHeight) || first.offsetHeight;
  if (!(pageHeight > 0)) return;
  const cs = getComputedStyle(first);
  const padY = parseFloat(cs.paddingTop || 0) + parseFloat(cs.paddingBottom || 0);
  const child = (el, tag) => Array.from(el.children).find(c => c.tagName === tag);
  const flow = [];
  for (const s of sections) {
    const article = child(s, 'ARTICLE');
    if (!article) continue;
    const header = child(s, 'HEADER');
    const footer = child(s, 'FOOTER');
    for (const el of Array.from(article.children)) flow.push({ el, header, footer });
  }
  // Very large documents stay as rendered rather than blocking on thousands
  // of layout measurements.
  if (!flow.length || flow.length > 4000) return;
  const parent = first.parentNode;
  for (const s of sections) s.remove();
  const makePage = (header, footer) => {
    const s = document.createElement('section');
    s.className = first.className;
    s.style.cssText = first.style.cssText;
    if (header) s.appendChild(header.cloneNode(true));
    const article = document.createElement('article');
    s.appendChild(article);
    if (footer) s.appendChild(footer.cloneNode(true));
    parent.appendChild(s);
    return { s, article };
  };
  let page = makePage(flow[0].header, flow[0].footer);
  const available = () => {
    const header = child(page.s, 'HEADER');
    const footer = child(page.s, 'FOOTER');
    const chrome = (header ? header.offsetHeight : 0) + (footer ? footer.offsetHeight : 0);
    return pageHeight - padY - chrome - 2;
  };
  let avail = available();
  for (const item of flow) {
    page.article.appendChild(item.el);
    // A single element taller than a page cannot be split further, so it
    // stays on its own page instead of being moved forever.
    if (page.article.getBoundingClientRect().height > avail && page.article.children.length > 1) {
      page.article.removeChild(item.el);
      page = makePage(item.header, item.footer);
      avail = available();
      page.article.appendChild(item.el);
    }
  }
}


// docx-preview doesn't render Word page borders (w:pgBorders), so read them
// from the document XML it just rendered and draw them as CSS borders on
// every page. Only the first section's border is used (the common case).
async function applyDocxPageBorders(blob, container) {
  if (!window.JSZip) return;
  let xml;
  try {
    const zip = await window.JSZip.loadAsync(blob);
    const part = zip.file('word/document.xml');
    if (!part) return;
    xml = await part.async('string');
  } catch (e) {
    return;
  }
  const block = xml.match(/<w:pgBorders\b[^>]*>([\s\S]*?)<\/w:pgBorders>/);
  if (!block) return;
  const display = (block[0].match(/w:display="([^"]+)"/) || [])[1] || 'allPages';
  const sides = {};
  for (const side of ['top', 'left', 'bottom', 'right']) {
    const el = block[1].match(new RegExp(`<w:${side}\\b[^>]*/>`));
    if (!el) continue;
    const val = (el[0].match(/w:val="([^"]+)"/) || [])[1];
    if (!val || val === 'nil' || val === 'none') continue;
    sides[side] = docxPageBorderCss(val, (el[0].match(/w:sz="([^"]+)"/) || [])[1], (el[0].match(/w:color="([^"]+)"/) || [])[1]);
  }
  if (!Object.keys(sides).length) return;
  Array.from(container.querySelectorAll('section.docx')).forEach((page, i) => {
    if (display === 'firstPage' && i > 0) return;
    if (display === 'notFirstPage' && i === 0) return;
    page.style.boxSizing = 'border-box';
    for (const side of Object.keys(sides)) page.style['border' + side[0].toUpperCase() + side.slice(1)] = sides[side];
  });
}

function renderPreviewUnsupported(stage, attachment, base) {
  const ext = (attachmentExt(attachment) || 'file').toUpperCase();
  stage.className = 'preview-stage preview-stage-unsupported';
  stage.innerHTML = `
    <div class="preview-message">
      <div class="preview-message-icon">${esc(ext)}</div>
      <h3>Preview isn't available for ${esc(ext)} files</h3>
      <p class="small muted">This file is kept in its original uploaded format. Download it to open it on your computer with the right application.</p>
      <p class="small muted">In-app preview currently supports PDF, images (JPG, PNG, GIF, WEBP, BMP, SVG), text/CSV, Word DOCX and Excel XLS/XLSX files. Other Office formats can be previewed when the server has a converter installed.</p>
      <a class="btn btn-primary btn-sm" href="${esc(base)}/${Number(attachment.id)}/download">Download ${esc(attachment.original_name)}</a>
    </div>`;
}

function renderPreviewError(stage, message, attachment, base) {
  stage.className = 'preview-stage preview-stage-unsupported';
  stage.innerHTML = `
    <div class="preview-message">
      <div class="preview-message-icon preview-message-icon-error">!</div>
      <h3>Couldn't load preview</h3>
      <p class="small muted">${esc(message)}</p>
      <a class="btn btn-primary btn-sm" href="${esc(base)}/${Number(attachment.id)}/download">Download ${esc(attachment.original_name)}</a>
    </div>`;
}

// Defence in depth for the client-side DOCX renderer: uploaded documents are
// untrusted input, so after docx-preview builds the DOM strip anything that
// could run script or reach the network (event handlers, javascript: URLs,
// scripts/iframes/objects/forms, external CSS/fetch URLs). The app's CSP
// already forbids inline scripts; this makes sure the preview stays inert
// even if a viewer version ever tried to inject something.
function sanitizePreviewDom(root) {
  const banned = new Set(['SCRIPT', 'IFRAME', 'FRAME', 'FRAMESET', 'OBJECT', 'EMBED', 'LINK', 'META', 'BASE', 'FORM', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'BUTTON', 'AUDIO', 'VIDEO', 'SOURCE', 'TRACK']);
  Array.from(root.querySelectorAll('*')).forEach(el => {
    const tag = el.tagName.toUpperCase();
    if (banned.has(tag)) { el.remove(); return; }
    if (tag === 'STYLE') {
      const css = el.textContent || '';
      if (/@import|expression\s*\(|javascript:/i.test(css)) el.remove();
      return;
    }
    Array.from(el.attributes).forEach(attr => {
      const name = attr.name.toLowerCase();
      const val = String(attr.value || '').trim().toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'action') {
        el.removeAttribute(attr.name);
        return;
      }
      if (name === 'href' || name === 'src' || name === 'xlink:href') {
        if (tag === 'A' || tag === 'AREA') { el.removeAttribute(attr.name); return; }
        if (!(val.startsWith('blob:') || val.startsWith('data:image/') || val.startsWith('#'))) el.removeAttribute(attr.name);
        return;
      }
      if (name === 'style') {
        const badUrl = (val.match(/url\s*\(([^)]*)\)/g) || []).some(u => !/url\s*\(\s*['"]?(blob:|data:image\/)/i.test(u));
        if (badUrl || /expression\s*\(|@import|javascript:/i.test(val)) el.removeAttribute('style');
      }
    });
    if (tag === 'A') { el.removeAttribute('target'); el.removeAttribute('rel'); }
  });
}

/* ---------- XLSX preview (spreadsheet grid, like the uploaded workbook) ---------- */

async function renderXlsxPreview(stage, XLSX, buffer) {
  const wb = XLSX.read(new Uint8Array(buffer), { type: 'array', cellDates: true, cellStyles: true });
  const all = (wb.SheetNames || []).map((name, i) => ({
    name,
    ws: wb.Sheets[name],
    hidden: !!(wb.Workbook && wb.Workbook.Sheets && wb.Workbook.Sheets[i] && wb.Workbook.Sheets[i].Hidden)
  })).filter(s => s.ws);
  if (!all.length) throw new Error('This workbook has no readable sheets.');
  // Hidden helper sheets stay hidden unless the workbook has nothing else.
  let sheets = all.filter(s => !s.hidden);
  if (!sheets.length) sheets = all;

  // Real OOXML styles for each sheet, read lazily and cached per sheet.
  let zip = null;
  let styleXfs = null;
  let sheetPaths = null;
  if (window.JSZip) {
    try {
      zip = await window.JSZip.loadAsync(buffer);
      styleXfs = await xlsxReadStyleXfs(zip);
      sheetPaths = await xlsxReadSheetPaths(zip);
    } catch (e) {
      zip = null;
    }
  }
  const styleCache = new Map();
  const loadSheetStyles = async (idx) => {
    const name = sheets[idx].name;
    if (!zip || !styleXfs || !sheetPaths) return null;
    if (styleCache.has(name)) return styleCache.get(name);
    let map = null;
    try { map = await xlsxReadSheetStyleMap(zip, styleXfs, sheetPaths.get(name)); } catch (e) { map = null; }
    styleCache.set(name, map);
    return map;
  };

  const wrap = document.createElement('div');
  wrap.className = 'preview-xlsx';
  const bar = document.createElement('div');
  bar.className = 'preview-sheet-bar';
  const scroll = document.createElement('div');
  scroll.className = 'preview-sheet-scroll';
  wrap.append(bar, scroll);
  stage.className = 'preview-stage preview-stage-xlsx';
  stage.replaceChildren(wrap);

  let sheetToken = 0;
  const showSheet = async (idx) => {
    const myToken = ++sheetToken;
    bar.querySelectorAll('.preview-sheet-tab').forEach((b, i) => b.classList.toggle('active', i === idx));
    const styleMap = await loadSheetStyles(idx);
    if (myToken !== sheetToken) return; // a newer tab click won
    scroll.replaceChildren(buildXlsxSheetNode(XLSX, sheets[idx], styleMap));
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
  };
  sheets.forEach((sheet, i) => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'preview-sheet-tab';
    tab.textContent = sheet.name;
    if (sheet.hidden) tab.title = 'Hidden sheet';
    tab.addEventListener('click', () => showSheet(i));
    bar.appendChild(tab);
  });
  await showSheet(0);
}

function xlsxColor(c) {
  if (!c || !c.rgb) return null;
  const s = String(c.rgb).replace(/^#/, '');
  if (/^[0-9a-fA-F]{8}$/.test(s)) return s.slice(0, 2).toLowerCase() === '00' ? null : '#' + s.slice(2).toLowerCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return '#' + s.toLowerCase();
  return null;
}

// Excel's default column width (8.43 characters of Calibri 11) and the
// row-number gutter width, in CSS pixels.
const XLSX_DEFAULT_COL_PX = 64;
const XLSX_ROW_HEAD_PX = 44;

/* ---------- XLSX styles read straight from the OOXML package ----------
   The bundled SheetJS community build exposes values and number formats but
   drops most visual styles, which would leave the grid plain while the real
   workbook has colored headers, borders and varied fonts. JSZip is already
   shipped for the DOCX viewer, so parse xl/styles.xml (fonts, fills, borders,
   cell formats), xl/theme/theme1.xml (theme colors) and each sheet's cell
   style indices, then merge them into what SheetJS does provide. */

// Excel's legacy indexed palette (indices 0-63; 64/65 are system colors).
const XLSX_INDEXED_COLORS = [
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF',
  '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080',
  '9999FF', '993366', 'FFFFCC', 'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF',
  '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF',
  '00CCFF', 'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99',
  '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699', '969696',
  '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333'
];

function xlsxParseXml(text) {
  if (!text) return null;
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  return doc.getElementsByTagName('parsererror').length ? null : doc;
}
function xlsxChildElements(el) {
  return el ? Array.from(el.children) : [];
}
function xlsxChildByName(el, name) {
  return el ? Array.from(el.children).find(c => c.localName === name) || null : null;
}

// OOXML theme colors come in clrScheme order (dk1, lt1, dk2, lt2, accents...)
// but cells address them with lt1/dk1 first, so reorder and apply tints.
function xlsxThemeColorList(doc) {
  if (!doc) return null;
  const scheme = doc.getElementsByTagNameNS('*', 'clrScheme')[0];
  if (!scheme) return null;
  const raw = xlsxChildElements(scheme).map(el => {
    const color = xlsxChildElements(el)[0];
    if (!color) return null;
    const val = color.getAttribute('val') || color.getAttribute('lastClr');
    return val ? '#' + val.toLowerCase() : null;
  });
  if (raw.length < 12) return raw.filter(Boolean);
  const [dk1, lt1, dk2, lt2] = raw;
  return [lt1, dk1, lt2, dk2, ...raw.slice(4)];
}

function xlsxApplyTint(hex, tint) {
  if (!tint || !hex) return hex;
  const n = parseInt(hex.slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
    const out = tint < 0 ? v * (1 + tint) : v + (255 - v) * tint;
    return Math.max(0, Math.min(255, Math.round(out)));
  });
  return '#' + channels.map(v => v.toString(16).padStart(2, '0')).join('');
}

// Returns a 6-digit CSS color ('#rrggbb') or null.
function xlsxParseColorEl(el, themeColors) {
  if (!el) return null;
  const rgb = el.getAttribute('rgb');
  if (rgb) {
    const s = rgb.replace(/^#/, '');
    return '#' + (s.length === 8 ? s.slice(2) : s).toLowerCase();
  }
  const indexed = el.getAttribute('indexed');
  if (indexed != null) {
    const i = Number(indexed);
    if (i === 64) return '#000000';
    if (i === 65) return '#ffffff';
    return XLSX_INDEXED_COLORS[i] ? '#' + XLSX_INDEXED_COLORS[i].toLowerCase() : null;
  }
  const theme = el.getAttribute('theme');
  if (theme != null && themeColors && themeColors[Number(theme)]) {
    return xlsxApplyTint(themeColors[Number(theme)], parseFloat(el.getAttribute('tint') || '0'));
  }
  if (el.getAttribute('auto') === '1') return '#000000';
  return null;
}

// Styles are normalized to the same shape SheetJS uses ({ rgb } color objects)
// so applyXlsxCellStyle handles both sources.
function xlsxRgbObj(cssHex) {
  return cssHex ? { rgb: 'FF' + cssHex.slice(1).toUpperCase() } : undefined;
}

function xlsxParseFontEl(el, themeColors) {
  if (!el) return null;
  const font = {};
  for (const child of xlsxChildElements(el)) {
    switch (child.localName) {
      case 'sz': font.sz = parseFloat(child.getAttribute('val')); break;
      case 'name': font.name = child.getAttribute('val'); break;
      case 'b': font.bold = true; break;
      case 'i': font.italic = true; break;
      case 'u': font.underline = true; break;
      case 'strike': font.strike = true; break;
      case 'color': font.color = xlsxRgbObj(xlsxParseColorEl(child, themeColors)); break;
      default: break;
    }
  }
  return font;
}

function xlsxParseBorderEl(el, themeColors) {
  if (!el) return null;
  const border = {};
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const sideEl = xlsxChildByName(el, side);
    const style = sideEl && sideEl.getAttribute('style');
    if (!style) continue;
    border[side] = { style, color: xlsxRgbObj(xlsxParseColorEl(xlsxChildByName(sideEl, 'color'), themeColors)) };
  }
  return Object.keys(border).length ? border : null;
}

async function xlsxReadStyleXfs(zip) {
  const stylesFile = zip.file('xl/styles.xml');
  if (!stylesFile) return null;
  const themeFile = zip.file('xl/theme/theme1.xml');
  const themeColors = themeFile ? xlsxThemeColorList(xlsxParseXml(await themeFile.async('string'))) : null;
  const doc = xlsxParseXml(await stylesFile.async('string'));
  if (!doc) return null;
  const root = doc.documentElement;
  const fonts = xlsxChildElements(xlsxChildByName(root, 'fonts')).map(el => xlsxParseFontEl(el, themeColors));
  const fills = xlsxChildElements(xlsxChildByName(root, 'fills')).map(el => {
    const pattern = xlsxChildByName(el, 'patternFill');
    const patternType = pattern && pattern.getAttribute('patternType');
    if (!patternType || patternType === 'none') return null;
    const fg = xlsxRgbObj(xlsxParseColorEl(xlsxChildByName(pattern, 'fgColor'), themeColors));
    return fg ? { patternType, fgColor: fg } : null;
  });
  const borders = xlsxChildElements(xlsxChildByName(root, 'borders')).map(el => xlsxParseBorderEl(el, themeColors));
  return xlsxChildElements(xlsxChildByName(root, 'cellXfs')).map(xf => {
    const alignment = {};
    const al = xlsxChildByName(xf, 'alignment');
    if (al) {
      const h = al.getAttribute('horizontal'); if (h) alignment.horizontal = h;
      const v = al.getAttribute('vertical'); if (v) alignment.vertical = v;
      if (al.getAttribute('wrapText') === '1') alignment.wrapText = true;
      const indent = al.getAttribute('indent'); if (indent) alignment.indent = Number(indent);
    }
    return {
      font: fonts[Number(xf.getAttribute('fontId') || 0)],
      fill: fills[Number(xf.getAttribute('fillId') || 0)],
      border: borders[Number(xf.getAttribute('borderId') || 0)],
      alignment
    };
  });
}

// Sheet name -> path inside the package (xl/worksheets/sheet1.xml, ...).
async function xlsxReadSheetPaths(zip) {
  const wbFile = zip.file('xl/workbook.xml');
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');
  if (!wbFile || !relsFile) return null;
  const wbDoc = xlsxParseXml(await wbFile.async('string'));
  const relsDoc = xlsxParseXml(await relsFile.async('string'));
  if (!wbDoc || !relsDoc) return null;
  const rels = new Map();
  for (const rel of relsDoc.getElementsByTagName('Relationship')) rels.set(rel.getAttribute('Id'), rel.getAttribute('Target'));
  const paths = new Map();
  for (const sheet of wbDoc.getElementsByTagName('sheet')) {
    const rid = sheet.getAttribute('r:id') ||
      sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    let target = rels.get(rid) || '';
    if (target.startsWith('/')) target = target.slice(1);
    else if (target && !target.startsWith('xl/')) target = 'xl/' + target;
    paths.set(sheet.getAttribute('name'), target);
  }
  return paths;
}

function xlsxColToIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// Scans just the cell opening tags for their style index - a full XML parse of
// a large worksheet is slower and memory-hungry for the little we need.
async function xlsxReadSheetStyleMap(zip, styleXfs, sheetPath) {
  const file = sheetPath ? zip.file(sheetPath) : null;
  if (!file) return null;
  const xml = await file.async('string');
  const map = new Map();
  const cellRe = /<c\b([^>]*?)\/?>/g;
  let m;
  while ((m = cellRe.exec(xml))) {
    const attrs = m[1];
    const sMatch = attrs.match(/\bs="(\d+)"/);
    if (!sMatch) continue;
    const refMatch = attrs.match(/\br="([A-Z]+)(\d+)"/);
    if (!refMatch) continue;
    const xf = styleXfs[Number(sMatch[1])];
    if (!xf) continue;
    map.set((Number(refMatch[2]) - 1) + ':' + xlsxColToIndex(refMatch[1]), xf);
  }
  return map;
}

function mergeXlsxStyles(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const out = { ...a };
  for (const key of ['font', 'fill', 'alignment', 'border']) {
    if (a[key] || b[key]) out[key] = { ...(a[key] || {}), ...(b[key] || {}) };
  }
  return out;
}

const XLSX_BORDER_STYLES = {
  hair: '1px dotted', dotted: '1px dotted',
  dashDot: '1px dashed', dashDotDot: '1px dashed', dashed: '1px dashed',
  mediumDashDot: '2px dashed', mediumDashDotDot: '2px dashed', mediumDashed: '2px dashed', slantDashDot: '2px dashed',
  thin: '1px solid', medium: '2px solid', thick: '3px solid', double: '3px double'
};

// SheetJS column descriptors: wpx = pixels, wch/width = characters (Excel's
// max-digit-width formula), hidden = collapsed.
function xlsxColWidthPx(col) {
  if (!col) return XLSX_DEFAULT_COL_PX;
  if (col.hidden) return 0;
  if (col.wpx != null) return Math.max(0, Math.round(col.wpx));
  const chars = col.wch != null ? col.wch : col.width;
  if (chars != null) {
    const mdw = col.MDW || 7;
    return Math.max(0, Math.floor(((256 * chars + Math.floor(128 / mdw)) / 256) * mdw));
  }
  return XLSX_DEFAULT_COL_PX;
}

function xlsxRowHeightPx(row) {
  if (!row) return null;
  if (row.hidden) return 0;
  if (row.hpx != null) return Math.round(row.hpx);
  if (row.hpt != null) return Math.round(row.hpt * 96 / 72);
  return null;
}

function applyXlsxBorder(td, side, b) {
  if (!b || !b.style || b.style === 'none') return;
  const css = XLSX_BORDER_STYLES[b.style] || '1px solid';
  const color = xlsxColor(b.color) || '#a0a4a8';
  const [width, style] = css.split(' ');
  td.style['border' + side] = `${width} ${style} ${color}`;
}

function xlsxCellHasSubstance(cell) {
  if (!cell || typeof cell !== 'object') return false;
  return (cell.v !== undefined && cell.v !== null && String(cell.v).trim() !== '') ||
    !!cell.f || (cell.w !== undefined && cell.w !== null && String(cell.w).trim() !== '');
}

function applyXlsxCellStyle(td, s) {
  if (!s || typeof s !== 'object') return;
  const font = s.font || {};
  if (font.name) td.style.fontFamily = `${font.name}, Calibri, "Segoe UI", sans-serif`;
  if (font.sz) td.style.fontSize = (font.sz * 96 / 72).toFixed(1) + 'px';
  if (font.bold) td.style.fontWeight = '700';
  if (font.italic) td.style.fontStyle = 'italic';
  if (font.underline) td.style.textDecoration = 'underline';
  if (font.strike) td.style.textDecoration = 'line-through';
  const fc = xlsxColor(font.color);
  if (fc) td.style.color = fc;
  const fill = s.fill || {};
  if (fill.patternType && fill.patternType !== 'none') {
    const bg = xlsxColor(fill.fgColor);
    if (bg) td.style.backgroundColor = bg;
  }
  const al = s.alignment || {};
  if (['left', 'center', 'right'].includes(al.horizontal)) td.style.textAlign = al.horizontal;
  if (['top', 'middle', 'bottom'].includes(al.vertical)) td.style.verticalAlign = al.vertical;
  if (al.wrapText) td.style.whiteSpace = 'pre-wrap';
  if (al.indent) td.style.paddingLeft = (4 + al.indent * 9) + 'px';
  const border = s.border || {};
  applyXlsxBorder(td, 'Top', border.top);
  applyXlsxBorder(td, 'Right', border.right);
  applyXlsxBorder(td, 'Bottom', border.bottom);
  applyXlsxBorder(td, 'Left', border.left);
}

// Builds one sheet as a safe DOM table (text via textContent, never HTML):
// only cells that actually hold something visible (a value, formula or
// formatted result) define the used range, so a workbook whose row 1048576
// merely has a stray space or formatting doesn't produce a million-row
// table. Large sheets are windowed to the first XLSX_PREVIEW_MAX_ROWS x
// XLSX_PREVIEW_MAX_COLS cells with a clear note.
function buildXlsxSheetNode(XLSX, sheet, styleMap) {
  const ws = sheet.ws;
  const cells = new Map();
  let minR = Infinity, minC = Infinity, maxR = -1, maxC = -1;
  let hasContent = false;
  for (const key of Object.keys(ws)) {
    if (key[0] === '!') continue;
    let cell;
    try { cell = ws[key]; } catch (e) { continue; }
    if (!cell || typeof cell !== 'object') continue;
    let addr;
    try { addr = XLSX.utils.decode_cell(key); } catch (e) { continue; }
    const ck = addr.r + ':' + addr.c;
    // Keep every cell (styled blanks inside the range still get rendered)...
    cells.set(ck, cell);
    // ...but only real content grows the used range.
    if (!xlsxCellHasSubstance(cell)) continue;
    hasContent = true;
    if (addr.r < minR) minR = addr.r;
    if (addr.c < minC) minC = addr.c;
    if (addr.r > maxR) maxR = addr.r;
    if (addr.c > maxC) maxC = addr.c;
  }
  if (!hasContent) {
    const p = document.createElement('p');
    p.className = 'small muted preview-sheet-empty';
    p.textContent = 'This sheet is empty.';
    return p;
  }

  // Merged ranges anchored inside the content (e.g. a merged title row)
  // expand the used range so they aren't cut off - but never past the
  // preview window. Absurd merge records are dropped outright: some
  // workbooks carry a stray merge like N1:XFD1048576 from whole-sheet
  // formatting, which is not a real merged block and would otherwise make
  // the sheet look 1,048,576 rows tall.
  const merges = (ws['!merges'] || []).filter(m => {
    if (!m || !m.s || !m.e) return false;
    const rows = m.e.r - m.s.r + 1;
    const cols = m.e.c - m.s.c + 1;
    return rows >= 1 && cols >= 1 && rows <= XLSX_PREVIEW_MAX_ROWS && cols <= XLSX_PREVIEW_MAX_COLS;
  });
  const rowLimit = minR + XLSX_PREVIEW_MAX_ROWS - 1;
  const colLimit = minC + XLSX_PREVIEW_MAX_COLS - 1;
  let changed = true;
  while (changed) {
    changed = false;
    merges.forEach(m => {
      if (m.s.r < minR || m.s.r > maxR || m.s.c < minC || m.s.c > maxC) return;
      const nr = Math.min(m.e.r, rowLimit);
      const nc = Math.min(m.e.c, colLimit);
      if (nr > maxR) { maxR = nr; changed = true; }
      if (nc > maxC) { maxC = nc; changed = true; }
    });
  }

  const endR = Math.min(maxR, rowLimit);
  const endC = Math.min(maxC, colLimit);
  const truncated = endR < maxR || endC < maxC;

  const frag = document.createDocumentFragment();
  if (truncated) {
    const note = document.createElement('div');
    note.className = 'preview-note preview-note-top';
    note.textContent = `Large sheet — showing rows ${minR + 1}–${endR + 1} of ${maxR + 1} and columns ${XLSX.utils.encode_col(minC)}–${XLSX.utils.encode_col(endC)} of ${XLSX.utils.encode_col(maxC)}. Download the file for the full sheet.`;
    frag.appendChild(note);
  }

  const mergeAt = new Map();
  const hidden = new Set();
  merges.forEach(m => {
    if (m.s.r < minR || m.s.c < minC || m.s.r > endR || m.s.c > endC) return;
    const r2 = Math.min(m.e.r, endR);
    const c2 = Math.min(m.e.c, endC);
    const rowspan = r2 - m.s.r + 1;
    const colspan = c2 - m.s.c + 1;
    if (rowspan <= 1 && colspan <= 1) return;
    mergeAt.set(m.s.r + ':' + m.s.c, { rowspan, colspan });
    for (let r = m.s.r; r <= r2; r++) {
      for (let c = m.s.c; c <= c2; c++) {
        if (r !== m.s.r || c !== m.s.c) hidden.add(r + ':' + c);
      }
    }
  });

  const table = document.createElement('table');
  table.className = 'preview-sheet-table';
  table.style.tableLayout = 'fixed';

  // Real Excel column widths (and hidden columns) from the workbook.
  const colMeta = ws['!cols'] || [];
  const colgroup = document.createElement('colgroup');
  const cornerCol = document.createElement('col');
  cornerCol.style.width = XLSX_ROW_HEAD_PX + 'px';
  colgroup.appendChild(cornerCol);
  let tableWidth = XLSX_ROW_HEAD_PX;
  for (let c = minC; c <= endC; c++) {
    const px = xlsxColWidthPx(colMeta[c]);
    tableWidth += px;
    const col = document.createElement('col');
    col.style.width = px + 'px';
    colgroup.appendChild(col);
  }
  table.appendChild(colgroup);
  table.style.width = tableWidth + 'px';

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const corner = document.createElement('th');
  corner.className = 'pv-sheet-corner';
  headRow.appendChild(corner);
  for (let c = minC; c <= endC; c++) {
    const th = document.createElement('th');
    th.className = 'pv-sheet-colhead';
    th.textContent = XLSX.utils.encode_col(c);
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  // Real row heights; rows hidden in Excel stay hidden.
  const rowMeta = ws['!rows'] || [];
  const tbody = document.createElement('tbody');
  for (let r = minR; r <= endR; r++) {
    const meta = rowMeta[r];
    if (meta && meta.hidden) continue;
    const tr = document.createElement('tr');
    const rowHeight = xlsxRowHeightPx(meta);
    if (rowHeight != null) tr.style.height = rowHeight + 'px';
    const rowHead = document.createElement('th');
    rowHead.className = 'pv-sheet-rowhead';
    rowHead.textContent = String(r + 1);
    tr.appendChild(rowHead);
    for (let c = minC; c <= endC; c++) {
      const key = r + ':' + c;
      if (hidden.has(key)) continue;
      const td = document.createElement('td');
      if (colMeta[c] && colMeta[c].hidden) td.classList.add('pv-sheet-col-hidden');
      const cell = cells.get(key);
      if (cell) {
        let text = '';
        try { text = XLSX.utils.format_cell(cell); } catch (e) { text = cell.v != null ? String(cell.v) : ''; }
        if (text == null) text = '';
        td.textContent = String(text);
        applyXlsxCellStyle(td, mergeXlsxStyles(cell.s, styleMap ? styleMap.get(key) : null));
        // Excel's default alignment by value type, when the cell sets none.
        if (!td.style.textAlign) {
          if (cell.t === 'n' || cell.t === 'd') td.style.textAlign = 'right';
          else if (cell.t === 'b') td.style.textAlign = 'center';
        }
        // Like Excel: non-wrapped text spills into empty neighbouring cells
        // and is clipped when the next cell has content. The neighbour's own
        // fill/border still paints over the spill.
        if (td.style.whiteSpace !== 'pre-wrap') {
          const rightKey = r + ':' + (c + 1);
          if (!hidden.has(rightKey) && !xlsxCellHasSubstance(cells.get(rightKey))) td.style.overflow = 'visible';
        }
      }
      const m = mergeAt.get(key);
      if (m) {
        if (m.rowspan > 1) td.rowSpan = m.rowspan;
        if (m.colspan > 1) td.colSpan = m.colspan;
      }
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  frag.appendChild(table);
  return frag;
}

/* ================================================================
   DELETE REQUESTS
   ================================================================ */

/* ================================================================
   PURCHASE ORDERS
   ================================================================ */

let poPageState = { page: 1, pageSize: loadPageSize('po', 10) };
let poListCache = [];

async function viewPurchaseOrders() {
  const [{ orders }, { banks }] = await Promise.all([
    api.get('/api/purchase-orders'),
    api.get('/api/banks')
  ]);
  BANKS_CACHE = banks;
  poListCache = orders;

  content.innerHTML = `
    <div class="panel panel-fill">
      <div class="panel-head">
        <h2>Purchase orders</h2>
        <div class="panel-toolbar">
          <select id="poStatusFilter">
            <option value="">All status</option>
            ${PO_STATUS_FLOW.map(s => `<option value="${s}">${poStatusLabel(s)}</option>`).join('')}
          </select>
          <input type="text" id="poSearch" placeholder="Search PO number or bank…" />
          <select id="poFyFilter">
            ${fyOptionsHtml('', true)}
          </select>
          <a class="btn btn-success btn-sm" id="exportPOBtn" href="/api/exports/purchase-orders">Export to Excel (with attachments)</a>
          <button class="btn btn-primary btn-sm" id="addPOBtn">+ Add purchase order</button>
        </div>
      </div>
      <div class="panel-body" style="padding:0;">
        <div id="poTableWrap"></div>
      </div>
    </div>
  `;

  document.getElementById('addPOBtn').addEventListener('click', () => openPOFormModal());
  document.getElementById('poStatusFilter').addEventListener('change', () => fetchPOs());
  document.getElementById('poFyFilter').addEventListener('change', (e) => {
    const fy = e.target.value;
    document.getElementById('exportPOBtn').href = '/api/exports/purchase-orders' + (fy ? '?fy=' + encodeURIComponent(fy) : '');
    fetchPOs();
  });
  document.getElementById('poSearch').addEventListener('input', debounce(() => {
    poPageState.page = 1;
    renderPOTablePage();
  }, 250));

  // Restore what the user was looking at last time (filters, page, sort)
  // so the list opens exactly as they left it after a re-login.
  poPageState = { page: 1, pageSize: loadPageSize('po', 10) };
  applySavedFilters('po');
  const savedPoFy = document.getElementById('poFyFilter').value;
  document.getElementById('exportPOBtn').href = '/api/exports/purchase-orders' + (savedPoFy ? '?fy=' + encodeURIComponent(savedPoFy) : '');
  const savedPoSort = LAST_STATE.sorts.po;
  if (savedPoSort) poSortState = { key: savedPoSort.key || null, dir: savedPoSort.dir || 'asc' };
  if (LAST_STATE.pages.po) poPageState.page = LAST_STATE.pages.po;
  fetchPOs(false);
}

async function fetchPOs(resetPage = true) {
  const status = document.getElementById('poStatusFilter').value;
  const fy = document.getElementById('poFyFilter').value;
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (fy) params.set('fy', fy);
  const { orders } = await api.get('/api/purchase-orders?' + params.toString());
  poListCache = orders;
  if (resetPage) poPageState.page = 1;
  renderPOTablePage();
}

async function renderPOTable() {
  await fetchPOs(false);
}

let poSortState = { key: null, dir: 'asc' };

function renderPOTablePage() {
  rememberListState('po', poPageState, poSortState);
  const wrap = document.getElementById('poTableWrap');
  const searchEl = document.getElementById('poSearch');
  const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
  const filtered = q
    ? poListCache.filter(p => (p.po_number || '').toLowerCase().includes(q) || p.bank_name.toLowerCase().includes(q))
    : poListCache;
  const sorted = sortRows(filtered, poSortState);
  const total = sorted.length;

  if (total === 0) {
    wrap.innerHTML = emptyState('No purchase orders found.');
    return;
  }

  const totalPages = Math.max(1, Math.ceil(total / poPageState.pageSize));
  if (poPageState.page > totalPages) poPageState.page = totalPages;
  const start = (poPageState.page - 1) * poPageState.pageSize;
  const pageItems = sorted.slice(start, start + poPageState.pageSize);

  wrap.innerHTML = `
    <div class="table-scroll">
    <table>
      <thead><tr>
        ${sortableTh('PO number', 'po_number', poSortState)}
        ${sortableTh('Bank', 'bank_name', poSortState)}
        ${sortableTh('Financial year', 'financial_year', poSortState)}
        ${sortableTh('Audit type', 'audit_type', poSortState)}
        ${sortableTh('Sent', 'date_sent', poSortState)}
        ${sortableTh('Received', 'date_received', poSortState)}
        ${sortableTh('Status', 'status', poSortState)}
      </tr></thead>
      <tbody>
        ${pageItems.map(p => `
          <tr class="bank-row" data-open-po="${p.id}" style="cursor:pointer;">
            <td><strong>${esc(p.po_number || '—')}</strong></td>
            <td>${esc(p.bank_name)}</td>
            <td class="mono small">${p.financial_year ? 'F.Y. ' + esc(p.financial_year) : '—'}</td>
            <td class="small muted">${esc(p.audit_type || '—')}</td>
            <td class="mono small">${fmtDate(p.date_sent)}</td>
            <td class="mono small">${fmtDate(p.date_received)}</td>
            <td data-stop-propagation>${isMaster()
              ? `<select class="status-pill-select po-s-${p.status}" data-po-id="${p.id}" title="Change status">${poStatusOptionsHtml(p.status)}</select>`
              : poStatusPill(p.status)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
    </div>
    ${paginationBar(total, poPageState, 'po')}
  `;

  wireStopPropagation(wrap);
  wrap.querySelectorAll('[data-open-po]').forEach(row => row.addEventListener('click', () => {
    openPODetail(row.dataset.openPo);
  }));
  // Master can change a PO's status straight from the list (the Level-1
  // exception is only report status in Report data) - updates in place
  // without reopening the detail modal or losing the current page/scroll.
  wrap.querySelectorAll('.status-pill-select[data-po-id]').forEach(sel => {
    sel.addEventListener('click', (e) => e.stopPropagation());
    sel.addEventListener('change', async (e) => {
      e.stopPropagation();
      const cached = poListCache.find(x => String(x.id) === sel.dataset.poId);
      const prev = cached ? cached.status : null;
      try {
        await api.put(`/api/purchase-orders/${sel.dataset.poId}/status`, { status: sel.value });
        if (cached) cached.status = sel.value;
        sel.className = `status-pill-select po-s-${sel.value}`;
        toast('Purchase order status updated.', 'success');
      } catch (err) {
        toast(err.message, 'error');
        if (prev) { sel.value = prev; sel.className = `status-pill-select po-s-${prev}`; }
      }
    });
  });
  wireSortableHeaders(wrap, poSortState, renderPOTablePage);
  wirePagination('po', poPageState, total, renderPOTablePage);
}

function openPOFormModal(order) {
  const editing = !!order;
  openModal(editing ? 'Edit purchase order' : 'Add purchase order', `
    <form id="poForm">
      <div class="field">
        <label>Bank *</label>
        <select name="bank_id" id="poBankSelect" required ${editing ? 'disabled' : ''}>
          <option value="">Select a bank…</option>
          ${BANKS_CACHE.map(b => `<option value="${b.id}" data-fy="${esc(b.financial_year || '')}" ${editing && order.bank_id === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
        </select>
      </div>
      <div class="two-col">
        <div class="field"><label>PO number</label><input type="text" name="po_number" maxlength="80" value="${esc(order?.po_number)}" /></div>
        <div class="field">
          <label>Financial year *</label>
          <select name="financial_year" id="poFySelect" required>
            ${fyOptionsHtml(order?.financial_year, false)}
          </select>
        </div>
      </div>
      ${multiTypeFieldHtml('audit_type', order?.audit_type, 'Audit type')}
      ${!editing ? `
        <div class="field">
          <label>Status</label>
          <select name="status">${poStatusOptionsHtml('sent')}</select>
        </div>
      ` : ''}
      <div class="two-col">
        <div class="field"><label>Date sent</label><input type="date" name="date_sent" value="${esc(order?.date_sent || '')}" /></div>
        <div class="field"><label>Date received</label><input type="date" name="date_received" value="${esc(order?.date_received || '')}" /></div>
      </div>
      <div class="field"><label>Notes</label><textarea name="notes" maxlength="2000">${esc(order?.notes)}</textarea></div>
      ${!editing ? `
        <div class="field">
          <label>Purchase order document <span class="small muted">(optional)</span></label>
          ${fileUploadHtml('poDocumentInput')}
          <span class="small muted">Attach the purchase order file (PDF, scan, etc.). It is saved with this purchase order and can be downloaded from its Documents tab.</span>
        </div>
      ` : ''}
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">${editing ? 'Save changes' : 'Add purchase order'}</button>
  `);

  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  wireMultiTypeField(document.getElementById('poForm'), 'audit_type');
  if (!editing) {
    document.getElementById('poBankSelect').addEventListener('change', (e) => {
      const opt = e.target.options[e.target.selectedIndex];
      const bankFy = opt ? opt.dataset.fy : '';
      if (bankFy) document.getElementById('poFySelect').value = bankFy;
    });
    wireFileUpload('poDocumentInput');
  }
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('poForm');
    if (!editing && !form.reportValidity()) return;
    const poDocument = !editing ? (document.getElementById('poDocumentInput').files[0] || null) : null;
    const payload = Object.fromEntries(new FormData(form).entries());
    // The document is uploaded separately to the PO's own attachments once
    // the PO exists - it is never sent as a report and never creates one.
    delete payload.file;
    collectMultiTypeField(form, payload, 'audit_type');

    try {
      if (editing) {
        await api.put(`/api/purchase-orders/${order.id}`, payload);
        toast('Purchase order updated.', 'success');
      } else {
        const { id: poId } = await api.post('/api/purchase-orders', payload);
        if (poDocument) {
          const fd = new FormData();
          fd.append('file', poDocument);
          try {
            await api.upload(`/api/purchase-orders/${poId}/attachments`, fd);
          } catch (e) {
            toast(`Purchase order added, but the document failed to upload: ${e.message}`, 'error');
            closeModal();
            renderPOTable();
            return;
          }
          toast('Purchase order and document added.', 'success');
        } else {
          toast('Purchase order added.', 'success');
        }
      }
      closeModal();
      renderPOTable();
    } catch (e) { toast(e.message, 'error'); }
  });
}

const PO_STATUS_FLOW = ['sent', 'received', 'pending', 'in_progress'];
const PO_STATUS_LABELS = { sent: 'Sent', received: 'Received', pending: 'Pending', in_progress: 'In progress' };
function poStatusLabel(status) {
  return PO_STATUS_LABELS[status] || status;
}
function poStatusOptionsHtml(selected) {
  return PO_STATUS_FLOW.map(s => `<option value="${s}" ${s === selected ? 'selected' : ''}>${poStatusLabel(s)}</option>`).join('');
}
// Its own pill-po-* class prefix (rather than the shared pill-${status}
// one) so purchase order colors never collide with report/bank/delete-
// request statuses that happen to share a word like "pending".
function poStatusPill(status) {
  return `<span class="pill pill-po-${safeClass(status)}">${esc(poStatusLabel(status))}</span>`;
}

async function openPODetail(id) {
  const [{ order, attachments }, { logs }] = await Promise.all([
    api.get(`/api/purchase-orders/${id}`),
    api.get(`/api/logs/entity?entity_type=purchase_order&entity_id=${id}`)
  ]);

  openModal(`Purchase order — ${order.po_number || '#' + order.id}`, `
    <div class="detail-grid" style="margin-bottom:16px;">
      <dt>Bank</dt><dd>${esc(order.bank_name)}</dd>
      <dt>Audit type</dt><dd>${esc(order.audit_type || '—')}</dd>
      <dt>Status</dt><dd>${poStatusPill(order.status)}</dd>
      <dt>Date sent</dt><dd class="mono">${fmtDate(order.date_sent)}</dd>
      <dt>Date received</dt><dd class="mono">${fmtDate(order.date_received)}</dd>
      <dt>Notes</dt><dd>${esc(order.notes || '—')}</dd>
      <dt>Added by</dt><dd>${esc(order.created_by_name)} &middot; ${fmtDate(order.created_at)}</dd>
    </div>

    <div class="tabs-inline">
      <div class="tab-inline active" data-tab="status">Update status</div>
      <div class="tab-inline" data-tab="attachments">Documents (${attachments.length})</div>
      <div class="tab-inline" data-tab="activity">Activity (${logs.length})</div>
    </div>

    <div id="tabStatus">
      <div class="field">
        <label>Set status</label>
        <select id="poStatusSelect">
          ${poStatusOptionsHtml(order.status)}
        </select>
      </div>
      <button class="btn btn-primary btn-sm" id="updatePOStatusBtn">Update status</button>
      <p class="small muted" style="margin-top:10px;">Marking as "received" without a date already set will stamp today's date automatically.</p>
    </div>

    <div id="tabAttachments" style="display:none;">
      <form id="poUploadForm" style="margin-bottom:14px; display:flex; gap:8px; align-items:center;">
        ${fileUploadHtml('poFileInput')}
        <button class="btn btn-primary btn-sm" type="submit">Upload</button>
      </form>
      <div id="poAttachmentsList">
        ${attachments.length === 0 ? '<p class="small muted">No documents uploaded yet.</p>' : attachments.map(a => `
          <div class="attachment-row">
            <div>
              <div>${esc(a.original_name)}</div>
              <div class="small muted">${(a.filesize / 1024).toFixed(1)} KB &middot; uploaded by ${esc(a.uploaded_by_name)} &middot; ${fmtDateTime(a.uploaded_at)} &middot; ${esc(attachmentPreviewLabel(a, attachmentPreviewKind(a)))}</div>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-primary btn-sm" data-preview-po-att="${a.id}">Preview</button>
              <a class="btn btn-ghost btn-sm" href="/api/purchase-orders/attachments/${a.id}/download">Download</a>
              ${isMaster()
                ? `<button class="btn btn-danger btn-sm" data-del-po-att="${a.id}">Delete</button>`
                : `<button class="btn btn-ghost btn-sm" data-req-del-po-att="${a.id}" data-label="${esc(a.original_name)}">Request delete</button>`}
            </div>
          </div>
        `).join('')}
      </div>
    </div>

    <div id="tabActivity" style="display:none;">
      <div class="scroll-panel">${renderEntityLogList(logs)}</div>
    </div>
  `, `
    <button class="btn btn-ghost" id="editPOBtn">Edit details</button>
    ${isMaster()
      ? `<button class="btn btn-danger" id="deletePOBtn">Delete</button>`
      : `<button class="btn btn-ghost" id="reqDeletePOBtn">Request delete</button>`}
    <button class="btn btn-primary" id="closePOBtn">Close</button>
  `);

  document.querySelectorAll('.tab-inline').forEach(t => t.addEventListener('click', () => {
    document.querySelectorAll('.tab-inline').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    document.getElementById('tabStatus').style.display = t.dataset.tab === 'status' ? 'block' : 'none';
    document.getElementById('tabAttachments').style.display = t.dataset.tab === 'attachments' ? 'block' : 'none';
    document.getElementById('tabActivity').style.display = t.dataset.tab === 'activity' ? 'block' : 'none';
  }));

  wireFileUpload('poFileInput');
  document.getElementById('closePOBtn').addEventListener('click', closeModal);

  document.getElementById('updatePOStatusBtn').addEventListener('click', async () => {
    const status = document.getElementById('poStatusSelect').value;
    try {
      await api.put(`/api/purchase-orders/${id}/status`, { status });
      toast('Status updated.', 'success');
      closeModal();
      renderPOTable();
    } catch (e) { toast(e.message, 'error'); }
  });

  document.getElementById('editPOBtn').addEventListener('click', () => {
    closeModal();
    openPOFormModal(order);
  });

  const poUploadForm = document.getElementById('poUploadForm');
  poUploadForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const file = document.getElementById('poFileInput').files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      await api.upload(`/api/purchase-orders/${id}/attachments`, fd);
      toast('Document uploaded.', 'success');
      closeModal();
      openPODetail(id);
    } catch (e2) { toast(e2.message, 'error'); }
  });

  modalRoot.querySelectorAll('[data-preview-po-att]').forEach(btn => btn.addEventListener('click', () => {
    openAttachmentPreview({
      attachments,
      attachmentId: Number(btn.dataset.previewPoAtt),
      base: '/api/purchase-orders/attachments',
      sideTitle: 'Purchase order',
      heading: order.po_number ? `PO ${order.po_number}` : `PO #${order.id}`,
      subheading: order.bank_name || '',
      listTitle: 'Documents'
    });
  }));

  modalRoot.querySelectorAll('[data-del-po-att]').forEach(btn => btn.addEventListener('click', () => {
    confirmAction('Delete document', 'This file will be permanently deleted. Continue?', async () => {
      await api.del(`/api/purchase-orders/attachments/${btn.dataset.delPoAtt}`);
      toast('Document deleted.', 'success');
      openPODetail(id);
    });
  }));
  modalRoot.querySelectorAll('[data-req-del-po-att]').forEach(btn => btn.addEventListener('click', () => {
    openDeleteRequestModal('po_attachment', btn.dataset.reqDelPoAtt, btn.dataset.label);
  }));

  const deletePOBtn = document.getElementById('deletePOBtn');
  if (deletePOBtn) {
    deletePOBtn.addEventListener('click', () => {
      confirmAction('Delete purchase order', 'This permanently deletes the purchase order and its documents. Continue?', async () => {
        await api.del(`/api/purchase-orders/${id}`);
        toast('Purchase order deleted.', 'success');
        closeModal();
        renderPOTable();
      });
    });
  }
  const reqDeletePOBtn = document.getElementById('reqDeletePOBtn');
  if (reqDeletePOBtn) {
    reqDeletePOBtn.addEventListener('click', () => {
      closeModal();
      openDeleteRequestModal('purchase_order', id, order.po_number || `PO #${order.id}`);
    });
  }
}

async function viewDeleteRequests() {
  content.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>${isMaster() ? 'Delete requests — approval queue' : 'Delete requests'}</h2>
        <div class="panel-toolbar">
          <select id="reqStatusFilter">
            <option value="">All</option>
            <option value="pending" selected>Pending</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
          </select>
          <input type="text" id="reqSearch" placeholder="Search item or reason…" />
        </div>
      </div>
      <div class="panel-body" style="padding:0;">
        <div id="reqTableWrap"></div>
      </div>
    </div>
  `;
  document.getElementById('reqStatusFilter').addEventListener('change', renderDeleteRequestsTable);
  document.getElementById('reqSearch').addEventListener('input', debounce(renderDeleteRequestsTable, 250));
  renderDeleteRequestsTable();
}

let reqSortState = { key: null, dir: 'asc' };

// Master and approver accounts may see review buttons (master on every
// request, an approver only on the ones assigned to them).
function canReviewDeleteRequests() {
  return isMaster() || (CURRENT_USER.roles || [CURRENT_USER.role]).includes('approver');
}

async function renderDeleteRequestsTable() {
  const status = document.getElementById('reqStatusFilter').value;
  // Unacknowledged rejections stay visible whatever the filter: they are the
  // reviewer's message to the requester, who must see and accept them.
  const me = Number(CURRENT_USER.id);
  const unackMine = r => Number(r.requested_by) === me && r.status === 'rejected' && !r.acknowledged_at;
  const { requests: all } = await api.get('/api/delete-requests');
  const requests = status
    ? all.filter(r => r.status === status || unackMine(r))
    : all;
  const searchEl = document.getElementById('reqSearch');
  const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
  const filtered = q
    ? requests.filter(r => r.entity_label.toLowerCase().includes(q) || r.reason.toLowerCase().includes(q))
    : requests;
  const sortedRequests = sortRows(filtered, reqSortState);
  const wrap = document.getElementById('reqTableWrap');

  if (sortedRequests.length === 0 && requests.length > 0) {
    wrap.innerHTML = emptyState('No requests match that search.');
    return;
  }
  if (requests.length === 0) {
    wrap.innerHTML = emptyState('No delete requests here.');
    return;
  }
  // The actions column exists when there is anything to do: reviewing for
  // master/approvers, or the requester's own edit / resend / accept actions.
  const hasRequesterActions = requests.some(r =>
    Number(r.requested_by) === me && (r.status === 'pending' || (r.status === 'rejected' && !r.acknowledged_at)));
  const showActions = canReviewDeleteRequests() || hasRequesterActions;
  lastDeleteRequests = requests;

  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          ${sortableTh('Item', 'entity_label', reqSortState)}
          ${sortableTh('Type', 'entity_type', reqSortState)}
          <th>Reason</th>
          ${sortableTh('Requested by', 'requested_by_name', reqSortState)}
          <th>Reviewer</th>
          ${sortableTh('Requested', 'requested_at', reqSortState)}
          ${sortableTh('Status', 'status', reqSortState)}
          ${showActions ? '<th></th>' : ''}
        </tr>
      </thead>
      <tbody>
        ${sortedRequests.map(r => {
          const isMine = Number(r.requested_by) === me;
          const canReviewThis = r.status === 'pending' && !isMine && (isMaster() || Number(r.assigned_to) === me);
          const canEdit = isMine && r.status === 'pending';
          const canResend = isMine && r.status === 'rejected';
          const canAck = isMine && r.status === 'rejected' && !r.acknowledged_at;
          const reviewer = esc(r.assigned_to_name || 'Master');
          // The rejection message shown to the requester with the details.
          const rejectionNote = isMine && r.status === 'rejected' && !r.acknowledged_at ? `
            <div class="req-note">
              <strong>Your delete request was rejected</strong> by ${esc(r.reviewed_by_name || 'Master')} on ${fmtDateTime(r.reviewed_at)}.
              ${r.review_comment ? `<br/><em>“${esc(r.review_comment)}”</em>` : ''}
              <br/>Item: ${esc(r.entity_label)} (${esc(r.entity_type)}) · Your reason: ${esc(r.reason)}
              <br/>Send the same request again if it should still be deleted, or accept the rejection - nothing changes either way.
            </div>` : '';
          return `
          <tr>
            <td><strong>${esc(r.entity_label)}</strong></td>
            <td class="small muted">${esc(r.entity_type)}</td>
            <td>${esc(r.reason)}${r.review_comment && !(isMine && r.status === 'rejected' && !r.acknowledged_at) ? `<br/><span class="small muted">${esc(r.reviewed_by_name || 'Master')}: ${esc(r.review_comment)}</span>` : ''}${rejectionNote}</td>
            <td>${esc(r.requested_by_name)}</td>
            <td>${reviewer}</td>
            <td class="mono">${fmtDateTime(r.requested_at)}</td>
            <td>${pill(r.status)}</td>
            ${showActions ? `
              <td>
                <div class="row-actions">
                  ${canReviewThis ? `
                    <button class="btn btn-primary btn-sm" data-approve="${r.id}">Approve</button>
                    <button class="btn btn-danger-soft btn-sm" data-reject="${r.id}">Reject</button>
                  ` : ''}
                  ${canEdit ? `<button class="btn btn-ghost btn-sm" data-edit-req="${r.id}">Edit reason</button>` : ''}
                  ${canResend ? `<button class="btn btn-primary btn-sm" data-resend="${r.id}">Send again</button>` : ''}
                  ${canAck ? `<button class="btn btn-ghost btn-sm" data-ack="${r.id}">Accept rejection</button>` : ''}
                </div>
                ${r.status === 'pending' && !canReviewThis && !isMine ? `<span class="small muted">Awaiting ${reviewer}</span>` : ''}
                ${r.status !== 'pending' && !canResend && !canAck ? `<span class="small muted">Reviewed ${fmtDateTime(r.reviewed_at)}</span>` : ''}
              </td>
            ` : ''}
          </tr>
        `; }).join('')}
      </tbody>
    </table>
  `;
  wireSortableHeaders(wrap, reqSortState, renderDeleteRequestsTable);

  wrap.querySelectorAll('[data-approve]').forEach(btn => btn.addEventListener('click', () => {
    reviewDeleteRequest(btn.dataset.approve, 'approve');
  }));
  wrap.querySelectorAll('[data-reject]').forEach(btn => btn.addEventListener('click', () => {
    reviewDeleteRequest(btn.dataset.reject, 'reject');
  }));
  wrap.querySelectorAll('[data-edit-req]').forEach(btn => btn.addEventListener('click', () => {
    editDeleteRequest(Number(btn.dataset.editReq));
  }));
  wrap.querySelectorAll('[data-resend]').forEach(btn => btn.addEventListener('click', () => {
    resendDeleteRequest(Number(btn.dataset.resend));
  }));
  wrap.querySelectorAll('[data-ack]').forEach(btn => btn.addEventListener('click', async () => {
    try {
      await api.post(`/api/delete-requests/${btn.dataset.ack}/acknowledge`);
      toast('Rejection accepted - the record stays as it is.', 'success');
      renderDeleteRequestsTable();
    } catch (e) { toast(e.message, 'error'); }
  }));
}

// Last loaded delete-request rows, used by the resend action.
let lastDeleteRequests = [];

// The requester can fix the reason while the request is still pending.
function editDeleteRequest(id) {
  const row = lastDeleteRequests.find(r => Number(r.id) === id);
  if (!row) return;
  openModal('Edit request reason', `
    <div class="field"><label>Item</label><input type="text" value="${esc(row.entity_label)}" disabled /></div>
    <div class="field"><label>Reason *</label><textarea id="editReqReason" maxlength="1000">${esc(row.reason)}</textarea></div>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">Save</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const reason = document.getElementById('editReqReason').value.trim();
    if (!reason) { toast('The reason is required.', 'error'); return; }
    try {
      await api.put(`/api/delete-requests/${id}`, { reason });
      toast('Request reason updated.', 'success');
      closeModal();
      renderDeleteRequestsTable();
    } catch (e) { toast(e.message, 'error'); }
  });
}

// Re-submits a rejected request with the same item, reason and reviewer.
async function resendDeleteRequest(id) {
  const row = lastDeleteRequests.find(r => Number(r.id) === id);
  if (!row) return;
  try {
    await api.post('/api/delete-requests', {
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      reason: row.reason,
      assigned_to: row.assigned_to || undefined
    });
    toast('The same request was sent again.', 'success');
    renderDeleteRequestsTable();
    refreshPendingBadge();
  } catch (e) { toast(e.message, 'error'); }
}

function reviewDeleteRequest(id, action) {
  openModal(action === 'approve' ? 'Approve deletion' : 'Reject request', `
    <p class="small muted">${action === 'approve' ? 'This will permanently delete the record.' : 'The record will be kept; the requester will see it was rejected.'}</p>
    <div class="field"><label>Comment (optional)</label><textarea id="reviewComment"></textarea></div>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn ${action === 'approve' ? 'btn-danger' : 'btn-primary'}" id="confirmBtn">${action === 'approve' ? 'Approve & delete' : 'Reject'}</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('confirmBtn').addEventListener('click', async () => {
    const comment = document.getElementById('reviewComment').value;
    try {
      await api.post(`/api/delete-requests/${id}/${action}`, { comment });
      toast(action === 'approve' ? 'Deleted and request closed.' : 'Request rejected.', 'success');
      closeModal();
      renderDeleteRequestsTable();
      refreshPendingBadge();
    } catch (e) { toast(e.message, 'error'); }
  });
}

/* ================================================================
   ACTIVITY (personal, date-wise diary)
   ================================================================ */

async function viewActivity() {
  let userPicker = '';
  if (isMaster()) {
    const { users } = await api.get('/api/users');
    userPicker = `
      <select id="activityUserFilter">
        <option value="">My activity</option>
        <option value="all">All users</option>
        ${users.map(u => `<option value="${u.id}">${esc(u.full_name)} (${(u.roles || [u.role]).join(', ')})</option>`).join('')}
      </select>
    `;
  }

  content.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>Activity log</h2>
        <div class="panel-toolbar">
          ${userPicker}
          <input type="text" id="activitySearch" placeholder="Search activity…" />
          <input type="date" id="activityDateFilter" />
          <button class="btn btn-warning btn-sm" id="activityClearFilterBtn">Clear filter</button>
          <button class="btn btn-info btn-sm" id="viewActivityReportBtn">View report</button>
          <button class="btn btn-warning btn-sm" id="clearActivityBtn">Clear my notes</button>
          ${isMaster() ? '<button class="btn btn-danger-soft btn-sm" id="clearAutoActivityBtn">Clear auto log</button>' : ''}
          <button class="btn btn-primary btn-sm" id="addActivityBtn">+ Log activity</button>
        </div>
      </div>
      <div class="panel-body" id="activityBody"></div>
    </div>
  `;

  document.getElementById('addActivityBtn').addEventListener('click', () => openActivityModal());
  document.getElementById('viewActivityReportBtn').addEventListener('click', () => {
    const filterEl = document.getElementById('activityUserFilter');
    // 'All users' has no single diary - the report covers the current user.
    const userId = filterEl && filterEl.value && filterEl.value !== 'all' ? filterEl.value : CURRENT_USER.id;
    openUserFullReport(userId);
  });
  document.getElementById('clearActivityBtn').addEventListener('click', () => {
    const filterEl = document.getElementById('activityUserFilter');
    const userId = filterEl && filterEl.value && filterEl.value !== 'all' ? filterEl.value : CURRENT_USER.id;
    const label = filterEl && filterEl.value && filterEl.value !== 'all' ? filterEl.options[filterEl.selectedIndex].text : 'your';
    confirmAction(
      'Clear activity',
      `This permanently deletes every manually-logged diary entry for ${esc(label)} (auto-logged actions from the audit trail are not affected here). This cannot be undone. Continue?`,
      async () => {
        const res = await api.del(`/api/activity?user_id=${userId}&type=manual`);
        toast(`Cleared ${res.cleared} entr${res.cleared === 1 ? 'y' : 'ies'}.`, 'success');
        closeModal();
        renderActivityList();
      }
    );
  });
  const clearAutoBtn = document.getElementById('clearAutoActivityBtn');
  if (clearAutoBtn) {
    clearAutoBtn.addEventListener('click', () => {
      const filterEl = document.getElementById('activityUserFilter');
      const userId = filterEl && filterEl.value && filterEl.value !== 'all' ? filterEl.value : CURRENT_USER.id;
      const label = filterEl && filterEl.value && filterEl.value !== 'all' ? filterEl.options[filterEl.selectedIndex].text : 'your own';
      confirmAction(
        'Clear auto-logged activity',
        `This permanently deletes the automatically-logged entries for ${esc(label)} - this also removes them from the system Logs tab, since it's the same underlying record. This cannot be undone. Continue?`,
        async () => {
          const res = await api.del(`/api/activity?user_id=${userId}&type=auto`);
          toast(`Cleared ${res.cleared} entr${res.cleared === 1 ? 'y' : 'ies'}.`, 'success');
          closeModal();
          renderActivityList();
        }
      );
    });
  }
  document.getElementById('activityClearFilterBtn').addEventListener('click', () => {
    document.getElementById('activitySearch').value = '';
    document.getElementById('activityDateFilter').value = '';
    renderActivityList();
  });
  document.getElementById('activitySearch').addEventListener('input', debounce(renderActivityList, 250));
  document.getElementById('activityDateFilter').addEventListener('change', renderActivityList);
  const filterEl = document.getElementById('activityUserFilter');
  if (filterEl) filterEl.addEventListener('change', renderActivityList);

  renderActivityList();
}

async function renderActivityList() {
  const filterEl = document.getElementById('activityUserFilter');
  const userId = filterEl ? filterEl.value : '';
  const q = document.getElementById('activitySearch').value.trim();
  const date = document.getElementById('activityDateFilter').value;
  const params = new URLSearchParams();
  if (userId) params.set('user_id', userId);
  if (q) params.set('q', q);
  if (date) params.set('date', date);

  const { entries } = await api.get('/api/activity?' + params.toString());
  const body = document.getElementById('activityBody');

  if (entries.length === 0) {
    body.innerHTML = emptyState('No activity found for these filters.', '&#128337;');
    return;
  }

  const grouped = {};
  entries.forEach(e => {
    if (!grouped[e.activity_date]) grouped[e.activity_date] = [];
    grouped[e.activity_date].push(e);
  });

  body.innerHTML = Object.keys(grouped).map(date => `
    <div class="activity-day-group">
      <div class="activity-day-heading">${fmtDate(date)} <span class="count">(${grouped[date].length} ${grouped[date].length === 1 ? 'entry' : 'entries'})</span></div>
      ${grouped[date].map(e => `
        <div class="activity-entry">
          <div class="time">${esc(e.activity_time)}</div>
          <div class="desc">${e.username ? `<strong>${esc(e.username)}</strong> · ` : ''}${esc(e.description)} ${e.source === 'auto' ? '<span class="pill pill-draft" style="margin-left:6px;">auto</span>' : ''}</div>
          ${(e.source === 'manual' && (e.user_id === CURRENT_USER.id || isMaster())) ? `
            <div class="entry-actions">
              <button class="icon-btn" data-edit-act="${e.id}" title="Edit">&#9998;</button>
              <button class="icon-btn" data-del-act="${e.id}" title="Delete">&#128465;</button>
            </div>
          ` : ''}
          ${(e.source === 'auto' && isMaster()) ? `
            <div class="entry-actions">
              <button class="icon-btn" data-del-act="${e.id}" title="Delete (master only)">&#128465;</button>
            </div>
          ` : ''}
        </div>
      `).join('')}
    </div>
  `).join('');

  body.querySelectorAll('[data-edit-act]').forEach(btn => btn.addEventListener('click', () => {
    const entry = entries.find(x => x.id == btn.dataset.editAct);
    openActivityModal(entry);
  }));
  body.querySelectorAll('[data-del-act]').forEach(btn => btn.addEventListener('click', () => {
    const isAuto = String(btn.dataset.delAct).startsWith('auto-');
    confirmAction(
      'Delete entry',
      isAuto ? 'This removes it from the audit trail too, since it\'s the same underlying record. Continue?' : 'Remove this activity entry?',
      async () => {
        await api.del(`/api/activity/${btn.dataset.delAct}`);
        toast('Entry deleted.', 'success');
        closeModal();
        renderActivityList();
      }
    );
  }));
}

// A printable summary of one user's work: profile, every activity entry
// (manual + auto, unlimited - not just what's shown on-screen), every
// report they created, and every delete request they've filed. Master can
// open this for anyone; a normal user only ever gets their own (enforced
// by which id gets passed in - see the "View report" button in Activity).
async function openUserFullReport(userId) {
  let profile;
  if (String(userId) === String(CURRENT_USER.id)) {
    profile = CURRENT_USER;
  } else {
    const { users } = await api.get('/api/users');
    profile = users.find(u => String(u.id) === String(userId));
    if (!profile) { toast('User not found.', 'error'); return; }
  }

  const [{ entries }, { reports }, { requests }] = await Promise.all([
    api.get(`/api/activity?user_id=${userId}`),
    api.get(`/api/reports?created_by=${userId}`),
    isMaster() ? api.get(`/api/delete-requests?requested_by=${userId}`) : api.get('/api/delete-requests')
  ]);

  const roles = profile.roles || [profile.role];

  openModal(`Full report — ${profile.full_name}`, `
    <div class="print-area">
      <div class="no-print print-actions-top">
        <button class="btn btn-ghost btn-sm" id="printUserReportTopBtn">Print / Save as PDF</button>
      </div>
      <h2 style="margin:0 0 2px;">${esc(profile.full_name)}</h2>
      <p class="small muted" style="margin:0 0 20px;">User activity report</p>

      <div class="detail-grid" style="margin-bottom:20px;">
        <dt>Username</dt><dd class="mono">${esc(profile.username)}</dd>
        <dt>Role(s)</dt><dd>${roles.map(r => rolePill(r)).join(' ')}</dd>
        ${profile.status ? `<dt>Status</dt><dd>${pill(profile.status)}</dd>` : ''}
      </div>

      <h3 style="font-size:14px;">Reports created (${reports.length})</h3>
      ${reports.length === 0 ? '<p class="small muted">No reports created by this user.</p>' : `
        <table style="margin-bottom:20px;">
          <thead><tr><th>Title</th><th>Bank</th><th>Status</th><th>Updated</th></tr></thead>
          <tbody>
            ${reports.map(r => `
              <tr><td>${esc(r.title)}</td><td>${esc(r.bank_name)}</td><td>${pill(r.status)}</td><td class="mono small">${fmtDateTime(r.updated_at)}</td></tr>
            `).join('')}
          </tbody>
        </table>
      `}

      <h3 style="font-size:14px;">Delete requests filed (${requests.length})</h3>
      ${requests.length === 0 ? '<p class="small muted">None filed.</p>' : `
        <table style="margin-bottom:20px;">
          <thead><tr><th>Item</th><th>Reason</th><th>Status</th><th>Requested</th></tr></thead>
          <tbody>
            ${requests.map(r => `
              <tr><td>${esc(r.entity_label)}</td><td>${esc(r.reason)}</td><td>${pill(r.status)}</td><td class="mono small">${fmtDateTime(r.requested_at)}</td></tr>
            `).join('')}
          </tbody>
        </table>
      `}

      <h3 style="font-size:14px;">Full activity (${entries.length})</h3>
      ${entries.length === 0 ? '<p class="small muted">No activity recorded.</p>' : `
        <div>
          ${entries.map(e => `
            <div class="activity-entry">
              <div class="time mono" style="width:150px;">${esc(e.activity_date)} ${esc(e.activity_time)}</div>
              <div class="desc">${esc(e.description)} ${e.source === 'auto' ? '<span class="pill pill-draft" style="margin-left:6px;">auto</span>' : ''}</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `, `
    <button class="btn btn-ghost no-print" id="printUserReportBtn">Print / Save as PDF</button>
    <button class="btn btn-primary no-print" id="closeReportBtn">Close</button>
  `, { wide: true });

  document.getElementById('closeReportBtn').addEventListener('click', closeModal);
  document.getElementById('printUserReportBtn').addEventListener('click', printReport);
  document.getElementById('printUserReportTopBtn').addEventListener('click', printReport);
}

function openActivityModal(entry) {
  const editing = !!entry;
  const now = appNowParts();
  const defaultDate = entry ? entry.activity_date : `${now.year}-${now.month}-${now.day}`;
  const defaultTime = entry ? entry.activity_time : `${now.hour}:${now.minute}`;

  openModal(editing ? 'Edit activity entry' : 'Log activity', `
    <form id="activityForm">
      <div class="two-col">
        <div class="field"><label>Date *</label><input type="date" name="activity_date" required value="${defaultDate}" /></div>
        <div class="field"><label>Time *</label><input type="time" name="activity_time" required value="${defaultTime}" /></div>
      </div>
      <div class="field">
        <label>What did you do? *</label>
        <textarea name="description" required maxlength="4000" placeholder="e.g. Called SBI branch manager regarding pending KYC documents">${editing ? esc(entry.description) : ''}</textarea>
      </div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">${editing ? 'Save changes' : 'Add entry'}</button>
  `);

  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('activityForm');
    if (!form.reportValidity()) return;
    const payload = Object.fromEntries(new FormData(form).entries());
    try {
      if (editing) {
        await api.put(`/api/activity/${entry.id}`, payload);
        toast('Entry updated.', 'success');
      } else {
        await api.post('/api/activity', payload);
        toast('Activity logged.', 'success');
      }
      closeModal();
      renderActivityList();
    } catch (e) { toast(e.message, 'error'); }
  });
}

/* ================================================================
   USERS (master only)
   ================================================================ */

const ROLE_RIGHTS = [
  {
    role: 'master',
    summary: 'Full control of the system.',
    rights: [
      'Add, edit, activate/deactivate and delete banks',
      'Create, edit and set any status on reports; upload/delete attachments',
      'Create team accounts, deactivate or delete them, reset passwords',
      'Approve or reject every delete request',
      'View the full system-wide audit log (every user, every action)',
      'View and manage every user\u2019s activity diary',
      'Keep their own activity diary'
    ]
  },
  {
    role: 'maker',
    summary: 'Creates and submits audit work.',
    rights: [
      'View banks and their reports (read-only - cannot add/edit/deactivate banks)',
      'Create reports and edit report details',
      'Move report status: draft \u2192 submitted',
      'Upload attachments to reports',
      'Request deletion of a report or attachment (goes to master for approval)',
      'Keep their own activity diary'
    ]
  },
  {
    role: 'checker',
    summary: 'Reviews submitted work.',
    rights: [
      'View banks and their reports (read-only)',
      'Edit report details',
      'Move report status: submitted \u2192 checked',
      'Upload attachments to reports',
      'Request deletion of a report or attachment (goes to master for approval)',
      'Keep their own activity diary'
    ]
  },
  {
    role: 'approver',
    summary: 'Gives final sign-off.',
    rights: [
      'View banks and their reports (read-only)',
      'Edit report details',
      'Move report status: checked \u2192 approved / rejected / closed',
      'Upload attachments to reports',
      'Request deletion of a report or attachment (goes to master for approval)',
      'Keep their own activity diary'
    ]
  }
];

async function viewUsers() {
  content.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>Team accounts</h2>
        <div class="panel-toolbar">
          <input type="text" id="userSearch" placeholder="Search name, username or role…" />
          <button class="btn btn-primary btn-sm" id="addUserBtn">+ Add user</button>
        </div>
      </div>
      <div class="panel-body" style="padding:0;">
        <div id="usersTableWrap"></div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>Roles &amp; permissions</h2>
        <span class="sub">What each role can and can't do</span>
      </div>
      <div class="panel-body">
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:14px;">
          ${ROLE_RIGHTS.map(r => `
            <div style="border:1px solid var(--border); border-radius:6px; padding:14px;">
              <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px;">
                ${rolePill(r.role)}
              </div>
              <div class="small muted" style="margin-bottom:10px;">${esc(r.summary)}</div>
              <ul style="margin:0; padding-left:18px; font-size:12.5px; line-height:1.7;">
                ${r.rights.map(right => `<li>${esc(right)}</li>`).join('')}
              </ul>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
  document.getElementById('addUserBtn').addEventListener('click', () => openUserModal());
  document.getElementById('userSearch').addEventListener('input', debounce(renderUsersTable, 250));
  renderUsersTable();
}

let userSortState = { key: null, dir: 'asc' };
let usersCache = [];

async function renderUsersTable() {
  const { users } = await api.get('/api/users');
  usersCache = users;
  const searchEl = document.getElementById('userSearch');
  const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
  const filtered = q
    ? users.filter(u => u.full_name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q) || (u.roles || [u.role]).some(r => r.toLowerCase().includes(q)))
    : users;
  const sortedUsers = sortRows(filtered, userSortState);
  const wrap = document.getElementById('usersTableWrap');

  if (users.length === 0) {
    wrap.innerHTML = emptyState('No team accounts yet. Add a maker, checker or approver.');
    return;
  }
  if (sortedUsers.length === 0) {
    wrap.innerHTML = emptyState('No users match that search.');
    return;
  }

  wrap.innerHTML = `
    <table>
      <thead><tr>
        ${sortableTh('Name', 'full_name', userSortState)}
        ${sortableTh('Username', 'username', userSortState)}
        <th>Roles</th>
        <th>2FA</th>
        ${sortableTh('Status', 'status', userSortState)}
        ${sortableTh('Created', 'created_at', userSortState)}
        <th></th>
      </tr></thead>
      <tbody>
        ${sortedUsers.map(u => `
          <tr class="bank-row" data-open-user="${u.id}" style="cursor:pointer;">
            <td>${esc(u.full_name)}</td>
            <td class="mono">${esc(u.username)}</td>
            <td>${(u.roles || [u.role]).map(r => rolePill(r)).join(' ')}</td>
            <td>${u.totp_enabled === 1 ? '<span class="pill pill-approved">2FA on</span>' : '<span class="pill pill-draft">2FA off</span>'}</td>
            <td>${pill(u.status)}</td>
            <td class="mono">${fmtDate(u.created_at)}</td>
            <td>
              <div class="row-actions">
                <button class="btn btn-ghost btn-sm" data-edit-roles="${u.id}">Edit roles</button>
                <button class="btn btn-ghost btn-sm" data-totp-user="${u.id}">2FA</button>
                <button class="btn btn-ghost btn-sm" data-toggle-user="${u.id}" data-status="${u.status}">${u.status === 'active' ? 'Deactivate' : 'Activate'}</button>
                <button class="btn btn-ghost btn-sm" data-reset="${u.id}">Reset password</button>
                <button class="btn btn-danger btn-sm" data-delete-user="${u.id}" data-name="${esc(u.username)}">Delete</button>
              </div>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;

  // Row click (outside the action buttons) opens the detail + recent
  // activity view, same pattern as Banks/Reports/Purchase orders.
  wrap.querySelectorAll('[data-open-user]').forEach(row => row.addEventListener('click', () => {
    openUserDetailModal(row.dataset.openUser);
  }));
  wireSortableHeaders(wrap, userSortState, renderUsersTable);
  wrap.querySelectorAll('[data-edit-roles]').forEach(btn => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const user = users.find(x => x.id == btn.dataset.editRoles);
    openEditRolesModal(user);
  }));
  wrap.querySelectorAll('[data-totp-user]').forEach(btn => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const user = users.find(x => x.id == btn.dataset.totpUser);
    openUser2faAdminModal(user);
  }));
  wrap.querySelectorAll('[data-toggle-user]').forEach(btn => btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const newStatus = btn.dataset.status === 'active' ? 'inactive' : 'active';
    try {
      await api.put(`/api/users/${btn.dataset.toggleUser}/status`, { status: newStatus });
      toast('User status updated.', 'success');
      renderUsersTable();
    } catch (e2) { toast(e2.message, 'error'); }
  }));
  wrap.querySelectorAll('[data-reset]').forEach(btn => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openResetPasswordModal(btn.dataset.reset);
  }));
  wrap.querySelectorAll('[data-delete-user]').forEach(btn => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    confirmAction(
      'Delete user',
      `Permanently delete "${esc(btn.dataset.name)}"? This only works if the account has no banks, reports, attachments or activity linked to it - otherwise deactivate it instead.`,
      async () => {
        await api.del(`/api/users/${btn.dataset.deleteUser}`);
        toast('User deleted.', 'success');
        closeModal();
        renderUsersTable();
      }
    );
  }));
}

// Same "click the row, see recent activity" pattern used for banks,
// reports and purchase orders - here scoped to what this one user has
// done. Only reachable from the Users tab, which is master-only already,
// so no extra role checks are needed for the management buttons below.
async function openUserDetailModal(userId) {
  const { users } = await api.get('/api/users');
  const user = users.find(u => String(u.id) === String(userId));
  if (!user) { toast('User not found.', 'error'); return; }

  const { entries } = await api.get(`/api/activity?user_id=${userId}`);
  const recent = entries.slice(0, 15);
  const roles = user.roles || [user.role];

  openModal(user.full_name, `
    <div class="two-pane">
      <div>
        <div class="detail-grid" style="margin-bottom:18px;">
          <dt>Username</dt><dd class="mono">${esc(user.username)}</dd>
          <dt>Roles</dt><dd>${roles.map(r => rolePill(r)).join(' ')}</dd>
          <dt>Status</dt><dd>${pill(user.status)}</dd>
          <dt>Created</dt><dd class="mono">${fmtDate(user.created_at)}</dd>
        </div>
      </div>
      <div>
        <h3 style="font-size:13.5px; margin: 0 0 10px;">Recent activity ${entries.length > recent.length ? `<span class="small muted">(showing latest ${recent.length} of ${entries.length})</span>` : ''}</h3>
        <div class="scroll-panel">
          ${recent.length === 0 ? '<p class="small muted">No activity recorded yet.</p>' : recent.map(e => `
            <div class="activity-entry">
              <div class="time mono" style="width:120px;">${esc(e.activity_date)} ${esc(e.activity_time)}</div>
              <div class="desc">${esc(e.description)} ${e.source === 'auto' ? '<span class="pill pill-draft" style="margin-left:6px;">auto</span>' : ''}</div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `, `
    <button class="btn btn-ghost" id="userFullReportBtn">Full report</button>
    <button class="btn btn-ghost" id="userEditRolesBtn">Edit roles</button>
    <button class="btn btn-ghost" id="userToggleBtn">${user.status === 'active' ? 'Deactivate' : 'Activate'}</button>
    <button class="btn btn-ghost" id="userResetBtn">Reset password</button>
    <button class="btn btn-danger" id="userDeleteBtn">Delete</button>
    <button class="btn btn-primary" id="closeUserDetailBtn">Close</button>
  `, { wide: true });

  document.getElementById('closeUserDetailBtn').addEventListener('click', closeModal);
  document.getElementById('userFullReportBtn').addEventListener('click', () => {
    closeModal();
    openUserFullReport(userId);
  });
  document.getElementById('userEditRolesBtn').addEventListener('click', () => {
    closeModal();
    openEditRolesModal(user);
  });
  document.getElementById('userToggleBtn').addEventListener('click', async () => {
    const newStatus = user.status === 'active' ? 'inactive' : 'active';
    try {
      await api.put(`/api/users/${user.id}/status`, { status: newStatus });
      toast('User status updated.', 'success');
      closeModal();
      renderUsersTable();
    } catch (e) { toast(e.message, 'error'); }
  });
  document.getElementById('userResetBtn').addEventListener('click', () => {
    closeModal();
    openResetPasswordModal(user.id);
  });
  document.getElementById('userDeleteBtn').addEventListener('click', () => {
    confirmAction(
      'Delete user',
      `Permanently delete "${esc(user.username)}"? This only works if the account has no banks, reports, attachments or activity linked to it - otherwise deactivate it instead.`,
      async () => {
        await api.del(`/api/users/${user.id}`);
        toast('User deleted.', 'success');
        closeModal();
        renderUsersTable();
      }
    );
  });
}

function roleCheckboxes(selected) {
  const sel = selected || [];
  const labels = { maker: 'Maker', checker: 'Checker', approver: 'Approver' };
  return `
    <div class="field">
      <label>Roles * <span class="small muted">(select any combination)</span></label>
      ${['maker', 'checker', 'approver'].map(r => `
        <label style="display:flex; align-items:center; gap:8px; font-weight:400; font-size:13.5px; padding:6px 0;">
          <input type="checkbox" name="roles" value="${r}" ${sel.includes(r) ? 'checked' : ''} style="width:auto;" />
          ${labels[r]}
        </label>
      `).join('')}
    </div>
  `;
}

function openUserModal() {
  openModal('Add user', `
    <form id="userForm">
      <div class="field"><label>Full name *</label><input type="text" name="full_name" required maxlength="120" /></div>
      <div class="field"><label>Username *</label><input type="text" name="username" required maxlength="64" pattern="[A-Za-z0-9._@-]+" /></div>
      <div class="field"><label>Temporary password *</label><input type="text" name="password" required minlength="10" maxlength="128" /><p class="small muted" style="margin-top:-8px;">Use 10-72 characters with uppercase, lowercase, a number and a special character.</p></div>
      ${roleCheckboxes([])}
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">Add user</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('userForm');
    if (!form.reportValidity()) return;
    const roles = Array.from(form.querySelectorAll('input[name="roles"]:checked')).map(el => el.value);
    if (roles.length === 0) {
      toast('Select at least one role.', 'error');
      return;
    }
    const payload = {
      full_name: form.full_name.value,
      username: form.username.value,
      password: form.password.value,
      roles
    };
    try {
      await api.post('/api/users', payload);
      toast('User created.', 'success');
      closeModal();
      renderUsersTable();
    } catch (e) { toast(e.message, 'error'); }
  });
}

function openEditRolesModal(user) {
  openModal(`Edit roles — ${user.full_name}`, `
    <form id="rolesForm">
      ${roleCheckboxes(user.roles || [user.role])}
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">Save roles</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('rolesForm');
    const roles = Array.from(form.querySelectorAll('input[name="roles"]:checked')).map(el => el.value);
    if (roles.length === 0) {
      toast('Select at least one role.', 'error');
      return;
    }
    try {
      await api.put(`/api/users/${user.id}/roles`, { roles });
      toast('Roles updated. They\u2019ll take effect next time this user logs in.', 'success');
      closeModal();
      renderUsersTable();
    } catch (e) { toast(e.message, 'error'); }
  });
}

function openResetPasswordModal(userId) {
  openModal('Reset password', `
    <form id="resetForm">
      <div class="field"><label>New password *</label><input type="text" name="new_password" required minlength="10" maxlength="128" /><p class="small muted" style="margin-top:-8px;">Use 10-72 characters with uppercase, lowercase, a number and a special character.</p></div>
    </form>
  `, `
    <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
    <button class="btn btn-primary" id="saveBtn">Reset</button>
  `);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('saveBtn').addEventListener('click', async () => {
    const form = document.getElementById('resetForm');
    if (!form.reportValidity()) return;
    const payload = Object.fromEntries(new FormData(form).entries());
    try {
      await api.post(`/api/users/${userId}/reset-password`, payload);
      toast('Password reset.', 'success');
      closeModal();
    } catch (e) { toast(e.message, 'error'); }
  });
}

/* ================================================================
   LOGS (master only) - system-wide audit trail
   ================================================================ */

async function viewLogs() {
  content.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>System audit log</h2>
        <div class="panel-toolbar">
          <input type="text" id="logSearch" placeholder="Search details or username…" />
          <input type="date" id="logFrom" />
          <input type="date" id="logTo" />
          <button class="btn btn-info btn-sm" id="logFilterBtn">Filter</button>
        </div>
      </div>
      <div class="panel-body" style="padding:0;">
        <div id="logsTableWrap"></div>
      </div>
    </div>
  `;
  document.getElementById('logFilterBtn').addEventListener('click', renderLogsTable);
  document.getElementById('logSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') renderLogsTable(); });
  renderLogsTable();
}

let logSortState = { key: null, dir: 'desc' };

async function renderLogsTable() {
  const q = document.getElementById('logSearch').value.trim();
  const from = document.getElementById('logFrom').value;
  const to = document.getElementById('logTo').value;
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (from) params.set('from', from);
  if (to) params.set('to', to);

  const { logs } = await api.get('/api/logs?' + params.toString());
  const sortedLogs = sortRows(logs, logSortState);
  const wrap = document.getElementById('logsTableWrap');

  if (sortedLogs.length === 0) {
    wrap.innerHTML = emptyState('No log entries match your filters.');
    return;
  }

  wrap.innerHTML = `
    <table>
      <thead><tr>
        ${sortableTh('Timestamp', 'timestamp', logSortState)}
        ${sortableTh('User', 'username', logSortState)}
        ${sortableTh('Action', 'action', logSortState)}
        <th>Details</th>
      </tr></thead>
      <tbody>
        ${sortedLogs.map(l => `
          <tr>
            <td class="mono">${fmtDateTime(l.timestamp)}</td>
            <td>${esc(l.username)}</td>
            <td><span class="pill pill-submitted">${esc(l.action)}</span></td>
            <td class="small">${esc(l.details || '—')}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  wireSortableHeaders(wrap, logSortState, renderLogsTable);
}

/* ---------------- go ---------------- */
init();




