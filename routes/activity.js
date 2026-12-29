const express = require('express');
const db = require('../db/database');
const { requireAuth, logAction } = require('../middleware/auth');
const { validate, likeTerm, LIMITS } = require('../lib/validate');
const { SQLITE_LOCAL_TIMESTAMP, SQLITE_LOCAL_DATE } = require('../lib/timezone');

const router = express.Router();

// System actions that shouldn't clutter the activity diary - not really
// "changes" to anything, just session bookkeeping.
const AUTO_ACTIVITY_EXCLUDED = ['login', 'logout'];

// Every action logged anywhere in the app (creating/editing a bank or
// report, uploading an attachment, changing a status, requesting or
// approving a delete, resetting a password, etc.) is written to audit_log
// already. Rather than make people re-type what they just did, we pull
// their own recent actions in automatically and merge them into their
// activity diary alongside anything they typed by hand.
function autoEntriesForUser(userId, date, q) {
  let sql = `SELECT a.id, a.user_id, u.username, a.action, a.details, ${SQLITE_LOCAL_TIMESTAMP} AS local_timestamp
             FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
             WHERE a.action NOT IN (${AUTO_ACTIVITY_EXCLUDED.map(() => '?').join(',')})`;
  const params = [...AUTO_ACTIVITY_EXCLUDED];
  // user_id 'all' (master only) merges every user's logged actions - e.g. who
  // previewed a file, requested its deletion, approved or rejected that
  // request, or downloaded it - with the username attached to each entry.
  if (userId !== 'all') {
    sql += ' AND a.user_id = ?';
    params.push(userId);
  }
  if (date) {
    sql += ` AND ${SQLITE_LOCAL_DATE} = date(?)`;
    params.push(date);
  }
  if (q) {
    sql += " AND (a.details LIKE ? ESCAPE '\\' OR a.action LIKE ? ESCAPE '\\' OR u.username LIKE ? ESCAPE '\\')";
    params.push(likeTerm(q), likeTerm(q), likeTerm(q));
  }
  sql += ' ORDER BY local_timestamp DESC';
  const rows = db.prepare(sql).all(...params);
  return rows.map(r => {
    const [d, t] = r.local_timestamp.split(' ');
    return {
      id: `auto-${r.id}`,
      source: 'auto',
      user_id: r.user_id,
      username: r.username,
      activity_date: d,
      activity_time: (t || '00:00:00').slice(0, 5),
      description: r.details || r.action
    };
  });
}

function manualEntriesForUser(userId, date, q) {
  let sql = 'SELECT * FROM activity_entries WHERE user_id = ?';
  const params = [userId];
  if (date) {
    sql += ' AND activity_date = ?';
    params.push(date);
  }
  if (q) {
    sql += " AND description LIKE ? ESCAPE '\\'";
    params.push(likeTerm(q));
  }
  const rows = db.prepare(sql).all(...params);
  return rows.map(r => ({
    id: r.id,
    source: 'manual',
    user_id: r.user_id,
    activity_date: r.activity_date,
    activity_time: r.activity_time,
    description: r.description
  }));
}

function sortEntries(entries) {
  return entries.sort((a, b) => {
    if (a.activity_date !== b.activity_date) return a.activity_date < b.activity_date ? 1 : -1;
    return a.activity_time < b.activity_time ? 1 : -1;
  });
}

// Every user (including master) keeps their own date-wise activity diary,
// e.g. "9-9-25 10:05 AM - Called SBI branch manager re: KYC docs" - plus
// every system action they took that day, added automatically. Normal
// users only ever see their own. Master can optionally pass ?user_id= to
// review someone else's diary (their manual entries + their own actions).
router.get('/', requireAuth, (req, res) => {
  const { date, user_id, q } = req.query;
  let targetUser = req.session.user.id;
  if (req.session.user.role === 'master' && user_id) {
    // 'all' merges every user's automatically-logged actions (no manual
    // diary entries - those belong to one person).
    targetUser = user_id === 'all' ? 'all' : user_id;
  }

  const entries = sortEntries([
    ...(targetUser === 'all' ? [] : manualEntriesForUser(targetUser, date, q)),
    ...autoEntriesForUser(targetUser, date, q)
  ]);
  res.json({ entries });
});

// Distinct dates that have entries, for building a quick date picker /
// "previous activity" list.
router.get('/dates', requireAuth, (req, res) => {
  const { user_id } = req.query;
  let targetUser = req.session.user.id;
  if (req.session.user.role === 'master' && user_id) {
    targetUser = user_id;
  }
  const dates = db.prepare(
    `SELECT activity_date, COUNT(*) AS count FROM activity_entries WHERE user_id = ? GROUP BY activity_date ORDER BY activity_date DESC`
  ).all(targetUser);
  res.json({ dates });
});

// Bulk-clear. `type` controls what gets cleared:
//   manual (default) - the diary entries someone typed themselves.
//     Master can clear any user's (pass ?user_id=); everyone else can
//     only ever clear their own - enforced below, not just by what the
//     UI offers.
//   auto - the automatically-logged entries pulled in from audit_log.
//     Master only, for anyone. This removes the underlying audit_log
//     rows too, so it also disappears from the master Logs tab - it's a
//     real deletion of system history, not a display filter, which is
//     why it's restricted to master.
//   all - both of the above in one call (master only).
router.delete('/', requireAuth, (req, res) => {
  const { user_id, date, type } = req.query;
  const clearType = type || 'manual';
  if (!['manual', 'auto', 'all'].includes(clearType)) {
    return res.status(400).json({ error: 'type must be manual, auto or all.' });
  }
  if (clearType !== 'manual' && req.session.user.role !== 'master') {
    return res.status(403).json({ error: 'Only master can clear auto-logged activity.' });
  }

  let targetUser = req.session.user.id;
  if (user_id) {
    if (req.session.user.role !== 'master' && String(user_id) !== String(req.session.user.id)) {
      return res.status(403).json({ error: 'You can only clear your own activity.' });
    }
    targetUser = user_id;
  }

  let clearedManual = 0;
  let clearedAuto = 0;

  if (clearType === 'manual' || clearType === 'all') {
    let sql = 'DELETE FROM activity_entries WHERE user_id = ?';
    const params = [targetUser];
    if (date) { sql += ' AND activity_date = ?'; params.push(date); }
    clearedManual = db.prepare(sql).run(...params).changes;
  }
  if (clearType === 'auto' || clearType === 'all') {
    let sql = `DELETE FROM audit_log WHERE user_id = ? AND action NOT IN (${AUTO_ACTIVITY_EXCLUDED.map(() => '?').join(',')})`;
    const params = [targetUser, ...AUTO_ACTIVITY_EXCLUDED];
    if (date) { sql += ` AND ${SQLITE_LOCAL_DATE} = date(?)`; params.push(date); }
    clearedAuto = db.prepare(sql).run(...params).changes;
  }

  logAction(req, 'clear_activity', 'activity', null, `Cleared ${clearedManual} manual and ${clearedAuto} auto activity entr(y/ies) for user ${targetUser}${date ? ' on ' + date : ''}`);
  res.json({ ok: true, cleared: clearedManual + clearedAuto, cleared_manual: clearedManual, cleared_auto: clearedAuto });
});

router.post('/', requireAuth, (req, res) => {
  const v = validate(req.body, {
    activity_date: { type: 'string', required: true, pattern: /^\d{4}-\d{2}-\d{2}$/ },
    activity_time: { type: 'string', required: true, max: 10 },
    description: { type: 'string', required: true, max: LIMITS.longText }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { activity_date, activity_time, description } = v.values;
  const info = db.prepare(
    `INSERT INTO activity_entries (user_id, activity_date, activity_time, description) VALUES (?, ?, ?, ?)`
  ).run(req.session.user.id, activity_date, activity_time, description.trim());

  logAction(req, 'add_activity', 'activity', Number(info.lastInsertRowid), `Logged activity for ${activity_date} ${activity_time}`);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/:id', requireAuth, (req, res) => {
  if (String(req.params.id).startsWith('auto-')) {
    return res.status(400).json({ error: 'This entry was logged automatically from your actions and can\'t be edited.' });
  }
  const entry = db.prepare('SELECT * FROM activity_entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Entry not found.' });
  if (entry.user_id !== req.session.user.id && req.session.user.role !== 'master') {
    return res.status(403).json({ error: 'You can only edit your own activity entries.' });
  }
  const v = validate(req.body, {
    activity_date: { type: 'string', pattern: /^\d{4}-\d{2}-\d{2}$/ },
    activity_time: { type: 'string', max: 10 },
    description: { type: 'string', max: LIMITS.longText }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const f = v.values;
  const field = (key) => Object.prototype.hasOwnProperty.call(req.body, key) ? f[key] : entry[key];
  db.prepare(
    `UPDATE activity_entries SET activity_date = ?, activity_time = ?, description = ? WHERE id = ?`
  ).run(field('activity_date'), field('activity_time'), field('description'), entry.id);

  logAction(req, 'update_activity', 'activity', entry.id, `Updated activity entry for ${entry.activity_date}`);
  res.json({ ok: true });
});

router.delete('/:id', requireAuth, (req, res) => {
  const idStr = String(req.params.id);
  if (idStr.startsWith('auto-')) {
    if (req.session.user.role !== 'master') {
      return res.status(403).json({ error: 'Only master can delete an automatically-logged entry.' });
    }
    const auditLogId = idStr.slice('auto-'.length);
    const row = db.prepare('SELECT * FROM audit_log WHERE id = ?').get(auditLogId);
    if (!row) return res.status(404).json({ error: 'Entry not found.' });
    db.prepare('DELETE FROM audit_log WHERE id = ?').run(auditLogId);
    // Deliberately not calling logAction() here for this specific delete -
    // logging "deleted a log entry" as a new log entry is fine and does
    // happen (see below), but we don't want it confused with the entry
    // that was just removed.
    logAction(req, 'delete_auto_activity', 'activity', null, `Deleted an auto-logged entry (was: ${row.details || row.action})`);
    return res.json({ ok: true });
  }
  const entry = db.prepare('SELECT * FROM activity_entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Entry not found.' });
  if (entry.user_id !== req.session.user.id && req.session.user.role !== 'master') {
    return res.status(403).json({ error: 'You can only delete your own activity entries.' });
  }
  db.prepare('DELETE FROM activity_entries WHERE id = ?').run(entry.id);
  logAction(req, 'delete_activity', 'activity', entry.id, `Deleted activity entry for ${entry.activity_date}`);
  res.json({ ok: true });
});

module.exports = router;
