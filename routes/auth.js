const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('../db/database');
const totp = require('../lib/totp');
const { validate, passwordError, LIMITS } = require('../lib/validate');
const { createLimiter } = require('../lib/rateLimit');
const { DISPLAY_TIME_ZONE } = require('../lib/timezone');

const loginLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  message: 'Too many sign-in attempts. Try again in a few minutes.'
});
// Layered on top of the per-IP+username limiter above so rotating IPs
// (distributed guessing against one account) or rotating usernames from
// one IP (credential stuffing) also hit a wall.
const loginIpLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: 'Too many sign-in attempts from this network. Try again in a few minutes.'
});
const loginUserLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many sign-in attempts for this account. Try again in a few minutes.'
});
const verifyLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many verification attempts. Try again in a few minutes.'
});
// Password/code re-authentication endpoints (change password, 2FA
// disable/regenerate/enable): counted per signed-in user, failures only.
const sensitiveLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many failed attempts. Try again in a few minutes.'
});
// Master viewing a user's 2FA secret is the most sensitive read in the
// app: rate-limited as well as audit-logged (see the admin route below).
const adminViewLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many 2FA secret views. Try again in a few minutes.'
});

// Compared against when the username doesn't exist, so a login attempt
// costs the same bcrypt time either way (no username enumeration by
// response timing).
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);

// Express 4 doesn't catch rejected promises from async handlers - every
// async route below goes through this so a bcrypt/DB failure becomes a
// clean 500 via the global error handler instead of a hung request or an
// unhandled rejection crashing the process.
// eslint-disable-next-line no-unused-vars
const wrapAsync = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// 429 guard for the sensitive per-user limiter. Returns true if blocked
// (response already sent).
function sensitiveBlocked(req, res, userId) {
  const verdict = sensitiveLimiter.check(String(userId));
  if (!verdict.ok) {
    res.setHeader('Retry-After', verdict.retryAfter);
    res.status(429).json({ error: verdict.message });
    return true;
  }
  return false;
}
const { requireAuth, requireRole, logAction, getEffectiveRoles } = require('../middleware/auth');

const router = express.Router();

/* ---------------- pending 2FA logins ----------------
   Password correct but TOTP required: a short-lived one-time token is
   issued instead of a session. Kept in memory (single process) with a
   5 minute expiry and a 5-attempt limit per token. */
const PENDING_TTL_MS = 5 * 60 * 1000;
const PENDING_MAX_ATTEMPTS = 5;
const pendingLogins = new Map(); // token -> { userId, expires, attempts }

function createPendingLogin(userId, ip) {
  for (const [token, entry] of pendingLogins) {
    if (Date.now() > entry.expires) pendingLogins.delete(token);
  }
  const token = crypto.randomBytes(32).toString('hex');
  pendingLogins.set(token, { userId, ip, expires: Date.now() + PENDING_TTL_MS, attempts: 0 });
  return token;
}

function establishSession(req, user, done) {
  // Always issue a fresh session ID at the moment of authentication, so a
  // session id created before login (or supplied by an attacker) can't be
  // reused after the user signs in (session fixation).
  const applyUser = () => {
    req.session.user = {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: user.role,
      roles: getEffectiveRoles(user)
    };
    req.session.authVersion = user.auth_version || 0;
    req.session.authCreatedAt = Date.now();
    if (done) done();
  };
  if (req.session.regenerate) req.session.regenerate(applyUser);
  else applyUser();
}

router.post('/login', wrapAsync(async (req, res) => {
  const v = validate(req.body, {
    username: { type: 'string', required: true, max: LIMITS.username },
    password: { type: 'string', required: true, max: LIMITS.password, trim: false }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { username, password } = v.values;

  const ipUserKey = `${req.ip}|${username.toLowerCase()}`;
  const userKey = username.toLowerCase();
  for (const [limiter, key] of [[loginLimiter, ipUserKey], [loginIpLimiter, req.ip], [loginUserLimiter, userKey]]) {
    const verdict = limiter.check(key);
    if (!verdict.ok) {
      res.setHeader('Retry-After', verdict.retryAfter);
      return res.status(429).json({ error: verdict.message });
    }
  }
  const recordFailure = (reason) => {
    loginLimiter.hit(ipUserKey);
    loginIpLimiter.hit(req.ip);
    loginUserLimiter.hit(userKey);
    // Security monitoring: failed sign-ins land in the master Logs tab
    // (username 'unknown' - nobody is signed in - with the attempted
    // username + reason in the details for the master to review).
    try {
      logAction(req, 'login_failed', 'user', null, `Failed login for username "${username}" (${reason})`);
    } catch (e) { /* never let audit logging break the login response */ }
  };

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  // Always run a bcrypt compare (against a dummy hash for unknown
  // usernames) and always answer unknown-user and wrong-password with the
  // same message - otherwise attackers can enumerate valid usernames (and
  // whether an account is deactivated) without knowing any password.
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    recordFailure(user ? 'invalid_password' : 'unknown_username');
    return res.status(401).json({ error: 'Invalid username or password.' });
  }
  if (user.status !== 'active') {
    // Only revealed after the correct password has been proven.
    recordFailure('account_inactive');
    return res.status(403).json({ error: 'This account has been deactivated. Contact the master admin.' });
  }
  // Successful password proof clears the failure counters for this
  // IP+username and this username (the per-IP counter intentionally keeps
  // counting, to slow credential stuffing across many accounts).
  loginLimiter.reset(ipUserKey);
  loginUserLimiter.reset(userKey);

  if (user.totp_enabled === 1) {
    // Password accepted, but no session yet - the client must now send
    // the authenticator code (or a recovery code) to /login/verify.
    return res.json({ totp_required: true, pending: createPendingLogin(user.id, req.ip) });
  }

  establishSession(req, user, () => {
    logAction(req, 'login', 'user', user.id, `${user.username} logged in`);
    res.json({ user: req.session.user });
  });
}));

router.post('/login/verify', wrapAsync(async (req, res) => {
  const verdict = verifyLimiter.check(String(req.ip));
  if (!verdict.ok) {
    res.setHeader('Retry-After', verdict.retryAfter);
    return res.status(429).json({ error: verdict.message });
  }
  verifyLimiter.hit(String(req.ip));
  const v = validate(req.body, {
    pending: { type: 'string', required: true, max: 200, pattern: /^[a-f0-9]{64}$/ },
    code: { type: 'string', required: true, max: 11, pattern: /^[A-Za-z0-9- ]+$/ }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { pending, code } = v.values;

  const entry = pendingLogins.get(pending);
  if (!entry || entry.ip !== req.ip) {
    return res.status(401).json({ error: 'This verification request has expired. Sign in again.' });
  }
  if (Date.now() > entry.expires) {
    pendingLogins.delete(pending);
    return res.status(401).json({ error: 'This verification request has expired. Sign in again.' });
  }
  if (entry.attempts >= PENDING_MAX_ATTEMPTS) {
    pendingLogins.delete(pending);
    return res.status(429).json({ error: 'Too many wrong codes. Sign in again.' });
  }
  entry.attempts += 1;

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(entry.userId);
  if (!user || user.status !== 'active') {
    pendingLogins.delete(pending);
    return res.status(401).json({ error: 'This account is no longer available. Contact the master admin.' });
  }

  const codeTry = totp.normalizeCode(code);
  let usedRecovery = false;

  // A live code is accepted once only - its time step gets burned.
  if (verifyTotpForUser(user, codeTry)) {
    pendingLogins.delete(pending);
    return finish2faLogin(req, res, user, false);
  }

  // Not a valid TOTP code - try the one-time recovery codes.
  const hashes = parseRecoveryHashes(user.recovery_codes);
  for (let i = 0; i < hashes.length; i++) {
    if (await bcrypt.compare(codeTry, hashes[i])) {
      hashes.splice(i, 1); // single use - burn it
      db.prepare('UPDATE users SET recovery_codes = ? WHERE id = ?')
        .run(JSON.stringify(hashes), user.id);
      usedRecovery = true;
      pendingLogins.delete(pending);
      return finish2faLogin(req, res, user, usedRecovery);
    }
  }

  res.status(401).json({ error: 'Invalid code. Try again or use a recovery code.' });
}));

function finish2faLogin(req, res, user, usedRecovery) {
  // establishSession regenerates the session id (fixation guard) before
  // stamping the authenticated user and replying.
  establishSession(req, user, () => {
    logAction(req, 'login', 'user', user.id, `${user.username} logged in${usedRecovery ? ' (recovery code used)' : ' (2FA verified)'}`);
    res.json({ user: req.session.user });
  });
}

function parseRecoveryHashes(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

// Decrypts a user's TOTP secret, transparently re-encrypting it under the
// current key if it was protected by the legacy hardcoded development key
// (see lib/totp.js). Successful use migrates the blob so the known-key
// fallback stops being load-bearing account by account.
function decryptTotpForUser(user) {
  const { secret, legacy } = totp.decryptSecretInfo(user.totp_secret);
  if (legacy) {
    try {
      db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?')
        .run(totp.encryptSecret(secret), user.id);
    } catch (e) { /* migration is best-effort; the secret itself decrypted fine */ }
  }
  return secret;
}

// Verifies a live TOTP code and burns its time step: the same code is never
// accepted twice, so an observed code can't be replayed within its
// ~90-second validity window (RFC 6238 §5.2). Recovery codes are handled
// separately by verifyCodeOrRecovery below.
function verifyTotpForUser(user, codeTry) {
  if (!user.totp_secret) return false;
  let step;
  try { step = totp.matchTotpStep(decryptTotpForUser(user), codeTry); } catch (e) { return false; }
  if (step === null) return false;
  if (step <= Number(user.totp_last_step || 0)) return false; // already used
  db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, user.id);
  user.totp_last_step = step;
  return true;
}

/* ---------------- 2FA management (signed in) ---------------- */

router.get('/2fa/status', requireAuth, (req, res) => {
  const user = db.prepare('SELECT totp_enabled FROM users WHERE id = ?').get(req.session.user.id);
  res.json({ enabled: !!(user && user.totp_enabled === 1) });
});

// Step 1 of enrollment: generate a fresh secret (stored disabled until
// the user confirms a live code). Any previous unused secret is replaced.
router.post('/2fa/setup', requireAuth, (req, res) => {
  const user = db.prepare('SELECT id, totp_enabled, username FROM users WHERE id = ?').get(req.session.user.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.totp_enabled === 1) {
    return res.status(400).json({ error: 'Two-factor authentication is already enabled.' });
  }
  const secret = totp.generateSecret();
  db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0 WHERE id = ?')
    .run(totp.encryptSecret(secret), user.id);
  const uri = totp.otpauthUri({ label: user.username, secret });
  logAction(req, '2fa_setup_started', 'user', user.id, `${user.username} started 2FA enrollment`);
  res.json({ secret, uri });
});

// Step 2: confirm a live code from the authenticator, then hand out
// one-time recovery codes (plaintext once - only hashes are stored).
router.post('/2fa/enable', requireAuth, wrapAsync(async (req, res) => {
  if (sensitiveBlocked(req, res, req.session.user.id)) return;
  const v = validate(req.body, { code: { type: 'string', required: true, max: 11, pattern: /^[0-9- ]+$/ } });
  if (!v.ok) return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
  const { code } = v.values;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.totp_enabled === 1) {
    return res.status(400).json({ error: 'Two-factor authentication is already enabled.' });
  }
  if (!user.totp_secret) {
    return res.status(400).json({ error: 'Start the setup again - no pending secret found.' });
  }

  let secret;
  try { secret = decryptTotpForUser(user); } catch (e) {
    return res.status(500).json({ error: 'Stored 2FA secret is unreadable - start the setup again.' });
  }
  if (!secret || !verifyTotpForUser(user, totp.normalizeCode(code))) {
    sensitiveLimiter.hit(String(user.id));
    return res.status(401).json({ error: 'Invalid code. Check the time on your phone and try again.' });
  }
  sensitiveLimiter.reset(String(user.id));

  const recoveryCodes = totp.generateRecoveryCodes();
  const hashes = await Promise.all(recoveryCodes.map(c => bcrypt.hash(totp.normalizeCode(c), 10)));
  db.prepare('UPDATE users SET totp_enabled = 1, recovery_codes = ? WHERE id = ?')
    .run(JSON.stringify(hashes), user.id);
  logAction(req, '2fa_enabled', 'user', user.id, `${user.username} enabled two-factor authentication`);
  res.json({ recovery_codes: recoveryCodes });
}));

// Turn 2FA off: needs the password plus a current authenticator or
// recovery code, so a stolen unlocked tab can't silently disable it.
router.post('/2fa/disable', requireAuth, wrapAsync(async (req, res) => {
  if (sensitiveBlocked(req, res, req.session.user.id)) return;
  const v = validate(req.body, {
    password: { type: 'string', required: true, max: LIMITS.password, trim: false },
    code: { type: 'string', required: true, max: 11, pattern: /^[A-Za-z0-9- ]+$/ }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { password, code } = v.values;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.totp_enabled !== 1) {
    return res.status(400).json({ error: 'Two-factor authentication is not enabled.' });
  }
  if (!(await bcrypt.compare(password, user.password_hash))) {
    sensitiveLimiter.hit(String(user.id));
    return res.status(401).json({ error: 'Password is incorrect.' });
  }

  if (!(await verifyCodeOrRecovery(user, totp.normalizeCode(code)))) {
    sensitiveLimiter.hit(String(user.id));
    return res.status(401).json({ error: 'Invalid code. Try again or use a recovery code.' });
  }
  sensitiveLimiter.reset(String(user.id));

  db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0, recovery_codes = NULL WHERE id = ?').run(user.id);
  logAction(req, '2fa_disabled', 'user', user.id, `${user.username} disabled two-factor authentication`);
  res.json({ ok: true });
}));

// Fresh set of one-time recovery codes (old ones are thrown away).
router.post('/2fa/recovery-codes', requireAuth, wrapAsync(async (req, res) => {
  if (sensitiveBlocked(req, res, req.session.user.id)) return;
  const v = validate(req.body, {
    password: { type: 'string', required: true, max: LIMITS.password, trim: false },
    code: { type: 'string', required: true, max: 11, pattern: /^[A-Za-z0-9- ]+$/ }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { password, code } = v.values;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.totp_enabled !== 1) {
    return res.status(400).json({ error: 'Enable two-factor authentication first.' });
  }
  if (!(await bcrypt.compare(password, user.password_hash))) {
    sensitiveLimiter.hit(String(user.id));
    return res.status(401).json({ error: 'Password is incorrect.' });
  }
  if (!(await verifyCodeOrRecovery(user, totp.normalizeCode(code)))) {
    sensitiveLimiter.hit(String(user.id));
    return res.status(401).json({ error: 'Invalid code. Try again or use a recovery code.' });
  }
  sensitiveLimiter.reset(String(user.id));

  const recoveryCodes = totp.generateRecoveryCodes();
  const hashes = await Promise.all(recoveryCodes.map(c => bcrypt.hash(totp.normalizeCode(c), 10)));
  db.prepare('UPDATE users SET recovery_codes = ? WHERE id = ?').run(JSON.stringify(hashes), user.id);
  logAction(req, '2fa_recovery_codes_regenerated', 'user', user.id, `${user.username} generated new recovery codes`);
  res.json({ recovery_codes: recoveryCodes });
}));

// Accepts either a live TOTP code or one of the stored recovery codes
// (consuming it, since recovery codes are single use).
async function verifyCodeOrRecovery(user, codeTry) {
  if (verifyTotpForUser(user, codeTry)) return true;
  const hashes = parseRecoveryHashes(user.recovery_codes);
  for (let i = 0; i < hashes.length; i++) {
    if (await bcrypt.compare(codeTry, hashes[i])) {
      hashes.splice(i, 1);
      db.prepare('UPDATE users SET recovery_codes = ? WHERE id = ?')
        .run(JSON.stringify(hashes), user.id);
      return true;
    }
  }
  return false;
}

/* ---------------- master 2FA administration ----------------
   Master-only: (1) view any user's TOTP secret so the master's own
   authenticator app can hold a backup of the user's codes, and
   (2) reset a user's 2FA entirely (lost phone etc.), after which the
   user can enroll again from their own Two-factor (2FA) menu. */

router.get('/2fa/admin/:id', requireAuth, requireRole('master'), (req, res) => {
  const adminKey = `admin2fa:${req.session.user.id}`;
  const verdict = adminViewLimiter.check(adminKey);
  if (!verdict.ok) {
    res.setHeader('Retry-After', verdict.retryAfter);
    return res.status(429).json({ error: verdict.message });
  }
  adminViewLimiter.hit(adminKey);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const enabled = user.totp_enabled === 1;
  const out = {
    user: { id: user.id, username: user.username, full_name: user.full_name },
    enabled,
    secret: null,
    uri: null,
    recovery_codes_left: parseRecoveryHashes(user.recovery_codes).length
  };
  if (enabled && user.totp_secret) {
    try {
      const secret = decryptTotpForUser(user);
      out.secret = secret;
      out.uri = totp.otpauthUri({ label: user.username, secret });
      // Viewing someone else's 2FA secret is exactly the kind of thing the
      // audit log exists for - record who looked at whose secret, when.
      logAction(req, '2fa_secret_viewed', 'user', user.id, `${req.session.user.username} viewed ${user.username}'s 2FA secret (backup)`);
    } catch (e) {
      return res.status(500).json({ error: 'Stored 2FA secret is unreadable. Reset the user\'s 2FA so they can enroll again.' });
    }
  }
  res.json(out);
});

// Wipes the target user's 2FA: secret, enabled flag and recovery codes.
// A fresh enroll is then possible from the user's own menu. Master
// cannot reset their own 2FA here - that goes through the normal
// disable flow, which verifies a current code first.
router.post('/2fa/admin/:id/reset', requireAuth, requireRole('master'), (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: 'Invalid user id.' });
  }
  if (targetId === req.session.user.id) {
    return res.status(400).json({ error: 'Use your own Two-factor (2FA) menu to turn off your own 2FA.' });
  }
  const user = db.prepare('SELECT id, username, totp_enabled FROM users WHERE id = ?').get(targetId);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.totp_enabled !== 1) {
    return res.status(400).json({ error: 'This user does not have 2FA enabled.' });
  }
  // auth_version bump: the target's existing sessions are invalidated too,
  // so their next sign-in is password-only (with the new 2FA state).
  db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0, recovery_codes = NULL, auth_version = COALESCE(auth_version, 0) + 1 WHERE id = ?').run(user.id);
  logAction(req, '2fa_reset_by_master', 'user', user.id, `${req.session.user.username} reset ${user.username}'s two-factor authentication`);
  res.json({ ok: true });
});

router.post('/logout', requireAuth, (req, res) => {
  const user = req.session.user;
  logAction(req, 'logout', 'user', user.id, `${user.username} logged out`);
  req.session.destroy(() => {
    res.clearCookie('audit.sid');
    res.json({ ok: true });
  });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.session.user, timeZone: DISPLAY_TIME_ZONE });
});

router.post('/change-password', requireAuth, wrapAsync(async (req, res) => {
  if (sensitiveBlocked(req, res, req.session.user.id)) return;
  const v = validate(req.body, {
    current_password: { type: 'string', required: true, max: LIMITS.password, trim: false },
    new_password: { type: 'string', required: true, max: LIMITS.password, trim: false }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { current_password, new_password } = v.values;
  const pwError = passwordError(new_password);
  if (pwError) return res.status(400).json({ error: pwError });
  if (new_password === current_password) {
    return res.status(400).json({ error: 'New password must be different from the current one.' });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const ok = await bcrypt.compare(current_password, user.password_hash);
  if (!ok) {
    sensitiveLimiter.hit(String(user.id));
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  sensitiveLimiter.reset(String(user.id));

  const hash = await bcrypt.hash(new_password, 10);
  // Bump auth_version so every OTHER session for this user is invalidated
  // immediately; keep this session (which just proved the old password).
  const newVersion = (user.auth_version || 0) + 1;
  db.prepare('UPDATE users SET password_hash = ?, auth_version = ? WHERE id = ?').run(hash, newVersion, user.id);
  req.session.authVersion = newVersion;
  logAction(req, 'change_password', 'user', user.id, `${user.username} changed their password`);
  res.json({ ok: true });
}));

module.exports = router;
