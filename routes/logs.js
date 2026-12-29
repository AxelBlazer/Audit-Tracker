const express = require('express');
const db = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { likeTerm } = require('../lib/validate');
const { SQLITE_LOCAL_DATE } = require('../lib/timezone');

const router = express.Router();

// Master-only: every logged-in action across the whole system (logins,
// creates, edits, status changes, uploads, deletions, approvals...).
router.get('/', requireAuth, requireRole('master'), (req, res) => {
  const { user_id, action, from, to, q } = req.query;
  let sql = 'SELECT * FROM audit_log WHERE 1=1';
  const params = [];
  if (user_id) { sql += ' AND user_id = ?'; params.push(user_id); }
  if (action) { sql += ' AND action = ?'; params.push(action); }
  if (from) { sql += ` AND ${SQLITE_LOCAL_DATE} >= date(?)`; params.push(from); }
  if (to) { sql += ` AND ${SQLITE_LOCAL_DATE} <= date(?)`; params.push(to); }
  if (q) { sql += " AND (details LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\')"; params.push(likeTerm(q), likeTerm(q)); }
  sql += ' ORDER BY timestamp DESC LIMIT 1000';
  const logs = db.prepare(sql).all(...params);
  res.json({ logs });
});

router.get('/actions', requireAuth, requireRole('master'), (req, res) => {
  const actions = db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action').all();
  res.json({ actions: actions.map(a => a.action) });
});

// Scoped, read-only slice of the audit log for one specific bank or
// report - who last touched it and what they did. Available to every
// authenticated user (not just master): it only reveals activity tied to
// the one record they're already looking at, not the full system log.
router.get('/entity', requireAuth, (req, res) => {
  const { entity_type, entity_id, limit } = req.query;
  if (!entity_type || !entity_id) {
    return res.status(400).json({ error: 'entity_type and entity_id are required.' });
  }
  if (!['bank', 'report', 'purchase_order'].includes(entity_type)) {
    return res.status(400).json({ error: 'entity_type must be bank, report or purchase_order.' });
  }
  const rowLimit = Math.min(1000, Math.max(1, parseInt(limit, 10) || 50));

  const clauses = [];
  const params = [];

  if (entity_type === 'report') {
    clauses.push('(entity_type = \'report\' AND entity_id = ?)');
    params.push(entity_id);
    const attachmentIds = db.prepare('SELECT id FROM attachments WHERE report_id = ?').all(entity_id).map(a => a.id);
    if (attachmentIds.length > 0) {
      clauses.push(`(entity_type = 'attachment' AND entity_id IN (${attachmentIds.map(() => '?').join(',')}))`);
      params.push(...attachmentIds);
    }
  } else if (entity_type === 'purchase_order') {
    // Purchase order log entries (create/edit/status/upload/delete) are
    // all logged with entity_type = 'purchase_order' directly - no
    // sub-entities to gather, unlike banks/reports.
    clauses.push('(entity_type = \'purchase_order\' AND entity_id = ?)');
    params.push(entity_id);
  } else {
    clauses.push('(entity_type = \'bank\' AND entity_id = ?)');
    params.push(entity_id);
    const reportIds = db.prepare('SELECT id FROM reports WHERE bank_id = ?').all(entity_id).map(r => r.id);
    if (reportIds.length > 0) {
      clauses.push(`(entity_type = 'report' AND entity_id IN (${reportIds.map(() => '?').join(',')}))`);
      params.push(...reportIds);
      const attachmentIds = db.prepare(
        `SELECT id FROM attachments WHERE report_id IN (${reportIds.map(() => '?').join(',')})`
      ).all(...reportIds).map(a => a.id);
      if (attachmentIds.length > 0) {
        clauses.push(`(entity_type = 'attachment' AND entity_id IN (${attachmentIds.map(() => '?').join(',')}))`);
        params.push(...attachmentIds);
      }
    }
    const poIds = db.prepare(
      `SELECT p.id FROM purchase_orders p
       JOIN banks b ON b.id = p.bank_id
       WHERE p.bank_id = ?
       AND (b.financial_year IS NULL OR p.financial_year IS NULL OR p.financial_year = b.financial_year)`
    ).all(entity_id).map(p => p.id);
    if (poIds.length > 0) {
      clauses.push(`(entity_type = 'purchase_order' AND entity_id IN (${poIds.map(() => '?').join(',')}))`);
      params.push(...poIds);
    }
  }

  const logs = db.prepare(
    `SELECT * FROM audit_log WHERE ${clauses.join(' OR ')} ORDER BY timestamp DESC LIMIT ?`
  ).all(...params, rowLimit);
  res.json({ logs });
});

module.exports = router;
