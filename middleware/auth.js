// middleware/auth.js
const db = require('../db/database');

// A team account's rights come from the user_roles table and can be more
// than one (e.g. maker + checker). users.role stays 'master' for the
// master account, or holds a team member's original single role as a
// fallback if user_roles is somehow empty for them.
function getEffectiveRoles(user) {
  if (user.role === 'master') return ['master'];
  const rows = db.prepare('SELECT role FROM user_roles WHERE user_id = ?').all(user.id);
  const roles = rows.map(r => r.role);
  return roles.length > 0 ? roles : [user.role];
}

// Absolute session lifetime (hours) on top of the 5-minute idle timeout in
// server.js: an active session is still cut off after this long, so a
// stolen cookie has a bounded useful life. 0 disables. Default 12h.
const ABSOLUTE_HOURS = parseFloat(process.env.SESSION_ABSOLUTE_HOURS ?? '12');
const ABSOLUTE_MS = Number.isFinite(ABSOLUTE_HOURS) && ABSOLUTE_HOURS > 0
  ? ABSOLUTE_HOURS * 60 * 60 * 1000
  : Infinity;

// Blocks the request unless a session user exists AND is still valid:
// the account must still exist + be active, its auth_version must match
// the session's (password changes/resets and 2FA resets bump auth_version
// in the DB, instantly invalidating every other session for that user),
// and the session must be younger than SESSION_ABSOLUTE_HOURS. Roles are
// also refreshed from the DB on every request, so master changing a user's
// roles takes effect immediately rather than at their next login. Without
// this revalidation, a deactivated/deleted user's rolling idle session
// would otherwise stay valid indefinitely while active.
function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Not logged in.' });
  }
  const destroyAnd401 = () => {
    req.session.destroy(() => res.status(401).json({ error: 'Session expired. Please sign in again.' }));
  };
  let dbUser;
  try {
    dbUser = db.prepare(
      'SELECT id, username, full_name, role, status, auth_version FROM users WHERE id = ?'
    ).get(req.session.user.id);
  } catch (e) {
    return next(e);
  }
  if (!dbUser || dbUser.status !== 'active') return destroyAnd401();
  if ((req.session.authVersion || 0) !== (dbUser.auth_version || 0)) return destroyAnd401();
  if (req.session.authCreatedAt && Date.now() - req.session.authCreatedAt > ABSOLUTE_MS) return destroyAnd401();

  req.session.user.username = dbUser.username;
  req.session.user.full_name = dbUser.full_name;
  req.session.user.role = dbUser.role;
  req.session.user.roles = getEffectiveRoles(dbUser);
  next();
}

// --- Bank level / Level-1 report status --------------------------------
// A bank's level lives in its `code` field, e.g. "Level-1" / "Level-2"
// (legacy variants like "Level1" / "Level 1" are also accepted). A range
// like "Level1-2" starts at Level 1, so it counts as a Level-1 bank.
// Returns the bank's starting level number, or null when no level is set.
function parseBankLevel(code) {
  if (!code) return null;
  const m = String(code).trim().toLowerCase().match(/level\D*(\d+)/);
  if (!m) return null;
  return parseInt(m[1], 10);
}
function isLevel1Bank(bank) {
  return !!bank && parseBankLevel(bank.code) === 1;
}
function getBankById(bankId) {
  if (!bankId) return null;
  return db.prepare('SELECT * FROM banks WHERE id = ?').get(bankId) || null;
}
// Level-1 rule (narrowed): the ONLY extra right a Level-1 bank gives is
// that any signed-in user - whatever their role level
// (maker/checker/approver) - may set that bank's REPORT status (in
// Report data) to any status. Everything else stays as before: bank
// edit/add/delete are master-only (no Edit button for non-master users
// in the bank list, even for Level-1 banks), PO status changes from the
// list are master-only, and deletions / delete-request approvals /
// user & log management stay master-only. Level > 1 keeps the previous
// role-based report-status workflow.
function isLevel1BankById(bankId) {
  return isLevel1Bank(getBankById(bankId));
}
function isLevel1Report(reportId) {
  const r = db.prepare('SELECT bank_id FROM reports WHERE id = ?').get(reportId);
  return r ? isLevel1BankById(r.bank_id) : false;
}
function isLevel1PO(poId) {
  const p = db.prepare('SELECT bank_id FROM purchase_orders WHERE id = ?').get(poId);
  return p ? isLevel1BankById(p.bank_id) : false;
}

// Blocks the request unless the session user's role is in `roles`.
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session || !req.session.user) {
      return res.status(401).json({ error: 'Not logged in.' });
    }
    if (!roles.includes(req.session.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to do that.' });
    }
    next();
  };
}

// Writes one row to the system-wide audit log. Called from every route
// that creates, edits, deletes, uploads, approves or rejects something,
// so the master "Logs" tab has a complete trail of activity.
function logAction(req, action, entityType, entityId, details) {
  const user = (req.session && req.session.user) || null;
  db.prepare(
    `INSERT INTO audit_log (user_id, username, action, entity_type, entity_id, details, ip_address)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    user ? user.id : null,
    user ? user.username : 'unknown',
    action,
    entityType || null,
    entityId || null,
    details || null,
    req.ip
  );
}

module.exports = { requireAuth, requireRole, logAction, getEffectiveRoles, parseBankLevel, isLevel1Bank, isLevel1BankById, isLevel1Report, isLevel1PO, getBankById };
