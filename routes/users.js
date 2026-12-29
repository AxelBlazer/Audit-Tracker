const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const { validate, passwordError, LIMITS } = require('../lib/validate');
const { requireAuth, requireRole, logAction } = require('../middleware/auth');

const router = express.Router();

// Async-handler wrapper (Express 4 doesn't catch rejections): bcrypt on
// these routes runs async so it doesn't block the event loop for everyone.
const wrapAsync = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const TEAM_ROLES = ['maker', 'checker', 'approver'];

function rolesForUsers(userIds) {
  if (userIds.length === 0) return {};
  const placeholders = userIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT user_id, role FROM user_roles WHERE user_id IN (${placeholders})`).all(...userIds);
  const map = {};
  rows.forEach(r => {
    if (!map[r.user_id]) map[r.user_id] = [];
    map[r.user_id].push(r.role);
  });
  return map;
}

function setRolesForUser(userId, roles) {
  db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(userId);
  const insert = db.prepare('INSERT INTO user_roles (user_id, role) VALUES (?, ?)');
  roles.forEach(r => insert.run(userId, r));
}

// Master manages the maker / checker / approver accounts. Each one can
// hold any combination of those three roles at once.
router.get('/', requireAuth, requireRole('master'), (req, res) => {
  const users = db.prepare(
    `SELECT id, username, full_name, role, status, created_at, totp_enabled FROM users WHERE role != 'master' ORDER BY created_at DESC`
  ).all();
  const roleMap = rolesForUsers(users.map(u => u.id));
  const withRoles = users.map(u => ({ ...u, roles: roleMap[u.id] || [u.role] }));
  res.json({ users: withRoles });
});

router.post('/', requireAuth, requireRole('master'), wrapAsync(async (req, res) => {
  const v = validate(req.body, {
    username: { type: 'string', required: true, max: LIMITS.username, pattern: /^[A-Za-z0-9._@-]+$/ },
    password: { type: 'string', required: true, max: LIMITS.password, trim: false },
    full_name: { type: 'string', required: true, max: LIMITS.fullName }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { username, password, full_name } = v.values;
  const roleList = Array.isArray(req.body.roles) ? req.body.roles : (req.body.roles ? [req.body.roles] : []);

  if (roleList.length === 0 || roleList.length > TEAM_ROLES.length) {
    return res.status(400).json({ error: 'Username, password, full name and at least one role are required.' });
  }
  const invalid = roleList.filter(r => !TEAM_ROLES.includes(r));
  if (invalid.length > 0) {
    return res.status(400).json({ error: `Invalid role(s): ${invalid.join(', ')}. Must be maker, checker and/or approver.` });
  }
  const pwError = passwordError(password);
  if (pwError) return res.status(400).json({ error: pwError });

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username.trim());
  if (existing) {
    return res.status(409).json({ error: 'That username is already taken.' });
  }

  const hash = await bcrypt.hash(password, 10);
  // users.role keeps the first selected role as a legacy/display fallback;
  // user_roles below is the authoritative set used for permission checks.
  const info = db.prepare(
    `INSERT INTO users (username, password_hash, full_name, role, status, created_by) VALUES (?, ?, ?, ?, 'active', ?)`
  ).run(username.trim(), hash, full_name.trim(), roleList[0], req.session.user.id);

  const newId = Number(info.lastInsertRowid);
  setRolesForUser(newId, roleList);

  logAction(req, 'create_user', 'user', newId, `Created account "${username}" with role(s): ${roleList.join(', ')}`);
  res.status(201).json({ id: newId });
}));

// Change which roles an existing team account holds (master only).
router.put('/:id/roles', requireAuth, requireRole('master'), (req, res) => {
  const { roles } = req.body;
  const roleList = Array.isArray(roles) ? roles : (roles ? [roles] : []);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user || user.role === 'master') {
    return res.status(404).json({ error: 'User not found.' });
  }
  if (roleList.length === 0 || roleList.length > TEAM_ROLES.length) {
    return res.status(400).json({ error: 'Select at least one role.' });
  }
  const invalid = roleList.filter(r => !TEAM_ROLES.includes(r));
  if (invalid.length > 0) {
    return res.status(400).json({ error: `Invalid role(s): ${invalid.join(', ')}.` });
  }

  setRolesForUser(user.id, roleList);
  // Keep the legacy column roughly in sync so anything still reading it
  // (older log entries, admin queries) sees a sensible primary role.
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(roleList[0], user.id);

  logAction(req, 'update_user_roles', 'user', user.id, `Set ${user.username}'s roles to: ${roleList.join(', ')}`);
  res.json({ ok: true });
});

router.put('/:id/status', requireAuth, requireRole('master'), (req, res) => {
  const { status } = req.body;
  if (!['active', 'inactive'].includes(status)) {
    return res.status(400).json({ error: 'Status must be active or inactive.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user || user.role === 'master') {
    return res.status(404).json({ error: 'User not found.' });
  }
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, user.id);
  logAction(req, 'update_user_status', 'user', user.id, `Set ${user.username} to ${status}`);
  res.json({ ok: true });
});

router.post('/:id/reset-password', requireAuth, requireRole('master'), wrapAsync(async (req, res) => {
  const v = validate(req.body, { new_password: { type: 'string', required: true, max: LIMITS.password, trim: false } });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const pwError = passwordError(v.values.new_password);
  if (pwError) return res.status(400).json({ error: pwError });
  const new_password = v.values.new_password;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user || user.role === 'master') {
    return res.status(404).json({ error: 'User not found.' });
  }
  const hash = await bcrypt.hash(new_password, 10);
  // auth_version bump: the target's live sessions die here (see
  // requireAuth in middleware/auth.js) - a password reset by master must
  // not leave a possibly-compromised old session running.
  db.prepare('UPDATE users SET password_hash = ?, auth_version = COALESCE(auth_version, 0) + 1 WHERE id = ?').run(hash, user.id);
  logAction(req, 'reset_password', 'user', user.id, `Reset password for ${user.username}`);
  res.json({ ok: true });
}));

// Hard delete. Only allowed when the account has no linked data (nothing
// it created or touched) - otherwise deleting it would either break
// foreign-key references or silently orphan records. In the normal case,
// deactivating the account (above) is the right move; this is for
// accounts that were created by mistake and never used.
router.delete('/:id', requireAuth, requireRole('master'), (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user || user.role === 'master') {
    return res.status(404).json({ error: 'User not found.' });
  }

  const counts = {
    banks: db.prepare('SELECT COUNT(*) AS c FROM banks WHERE created_by = ?').get(user.id).c,
    reports: db.prepare('SELECT COUNT(*) AS c FROM reports WHERE created_by = ?').get(user.id).c,
    attachments: db.prepare('SELECT COUNT(*) AS c FROM attachments WHERE uploaded_by = ?').get(user.id).c,
    activity: db.prepare('SELECT COUNT(*) AS c FROM activity_entries WHERE user_id = ?').get(user.id).c,
    delete_requests: db.prepare('SELECT COUNT(*) AS c FROM delete_requests WHERE requested_by = ? OR reviewed_by = ?').get(user.id, user.id).c
  };
  const linked = Object.entries(counts).filter(([, c]) => c > 0);
  if (linked.length > 0) {
    const summary = linked.map(([k, c]) => `${c} ${k.replace('_', ' ')}`).join(', ');
    return res.status(409).json({
      error: `Cannot delete "${user.username}" - this account has linked data (${summary}). Deactivate the account instead to keep audit history intact, or reassign/remove that data first.`
    });
  }

  db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
  logAction(req, 'delete_user', 'user', user.id, `Deleted user account "${user.username}"`);
  res.json({ ok: true });
});

module.exports = router;
