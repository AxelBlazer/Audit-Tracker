// Login page logic (formerly an inline <script> in index.html - external
// so the Content-Security-Policy can ban inline scripts outright).
const form = document.getElementById('loginForm');
const errBox = document.getElementById('loginError');
const btn = document.getElementById('loginBtn');

// Auto-logged-out elsewhere (session heartbeat / dead download link) sends
// the user back here with ?expired=1 - explain why they're on the login page.
if (new URLSearchParams(window.location.search).get('expired')) {
  errBox.textContent = 'Your session has expired. Please sign in again.';
  errBox.classList.add('show');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errBox.classList.remove('show');
  btn.disabled = true;
  btn.textContent = 'Signing in...';

  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Login failed.');
    }
    if (data.totp_required) {
      // Password accepted - now ask for the authenticator code.
      pendingToken = data.pending;
      showTotpStep();
      return;
    }
    window.location.href = restoreTarget(data.user);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.add('show');
    btn.disabled = false;
    btn.textContent = 'Sign in';
  }
});

let pendingToken = null;

function showTotpStep() {
  errBox.classList.remove('show');
  document.getElementById('loginForm').style.display = 'none';
  document.getElementById('totpStep').style.display = '';
  document.getElementById('totpCode').focus();
}

document.getElementById('totpBackBtn').addEventListener('click', () => {
  pendingToken = null;
  document.getElementById('totpStep').style.display = 'none';
  document.getElementById('loginForm').style.display = '';
  errBox.classList.remove('show');
  btn.disabled = false;
  btn.textContent = 'Sign in';
  document.getElementById('username').focus();
});

document.getElementById('totpForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  errBox.classList.remove('show');
  const totpBtn = document.getElementById('totpBtn');
  totpBtn.disabled = true;
  totpBtn.textContent = 'Verifying...';
  try {
    const res = await fetch('/api/auth/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending: pendingToken, code: document.getElementById('totpCode').value })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Verification failed.');
    window.location.href = restoreTarget(data.user);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.add('show');
    totpBtn.disabled = false;
    totpBtn.textContent = 'Verify';
  }
});

// Send the user back to where they were when they logged out last time
// (the SPA saves its current view per user id in localStorage) instead
// of always landing on the dashboard.
function restoreTarget(user) {
  try {
    const key = 'audit-tracker-last-' + user.id;
    // sessionStorage is per-tab and survives this logout -> login navigation.
    // localStorage is only a one-time fallback for state saved by older
    // versions of the app.
    const raw = sessionStorage.getItem(key) || localStorage.getItem(key);
    const saved = JSON.parse(raw || 'null');
    if (saved && saved.hash && /^#[a-z-]+$/.test(saved.hash)) {
      // Clean URL: the dashboard reads the saved view from sessionStorage
      // and routes internally - no .html filename or #hash in the address bar.
      sessionStorage.setItem(key, JSON.stringify(saved));
    }
    return '/app';
  } catch (e) {
    return '/app';
  }
}

// If already logged in, skip straight to the dashboard.
fetch('/api/auth/me').then(r => r.ok ? r.json() : null).then(data => {
  if (data) window.location.href = restoreTarget(data.user);
});

function updateLoginThemeLabel() {
  const label = document.getElementById('themeLabel');
  if (!label) return;
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  label.textContent = isDark ? 'Dark theme' : 'Light theme';
}
updateLoginThemeLabel();

document.getElementById('themeToggle').addEventListener('click', () => {
  const root = document.documentElement;
  const isDark = root.getAttribute('data-theme') === 'dark';
  root.classList.add('theme-switching');
  setTimeout(() => root.classList.remove('theme-switching'), 350);
  if (isDark) root.removeAttribute('data-theme'); else root.setAttribute('data-theme', 'dark');
  try { localStorage.setItem('audit-tracker-theme', isDark ? 'light' : 'dark'); } catch (e) {}
  updateLoginThemeLabel();
});
