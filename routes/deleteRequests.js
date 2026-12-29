const express = require('express');
const path = require('path');
const fs = require('fs');
const db = require('../db/database');
const { requireAuth, logAction, getEffectiveRoles } = require('../middleware/auth');
const { validate, LIMITS } = require('../lib/validate');
const { safeStoredPath } = require('../lib/fileVault');

function safeComment(value) {
  return typeof value === 'string' ? value.trim().slice(0, LIMITS.remark) || null : null;
}

// Who may review (approve/reject) a delete request: master, or the approver
// it was assigned to. Nobody reviews their own request - a user cannot
// delete what they asked to delete, even with approver rights.
function canReview(user, request) {
  if (request.requested_by === user.id) return false;
  if (user.role === 'master') return true;
  const roles = user.roles || [user.role];
  return request.assigned_to === user.id && roles.includes('approver');
}

const router = express.Router();
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');

// Reviewers a delete request can be addressed to: active accounts holding
// the approver role - everyone except the requester themselves, who must
// never review their own request. Master is not listed (the request falls
// back to master automatically when no approver is chosen, and master can
// always step in), so only the approver role qualifies here.
router.get('/reviewers', requireAuth, (req, res) => {
  const users = db.prepare(
    `SELECT id, username, full_name, role FROM users WHERE status = 'active' ORDER BY username`
  ).all();
  const reviewers = users
    .filter(u => u.id !== req.session.user.id && u.role !== 'master')
    .map(u => ({ id: u.id, username: u.username, full_name: u.full_name, roles: getEffectiveRoles(u) }))
    .filter(u => u.roles.includes('approver'))
    .map(({ id, username, full_name }) => ({ id, username, full_name }));
  res.json({ reviewers });
});

// Normal users (maker/checker/approver) cannot delete banks, reports,
// purchase orders or any file (report attachments, PO documents)
// directly - they raise a request here that is addressed to a reviewer
// (master or an approver). That reviewer approves it (which performs the
// deletion) or rejects it (nothing happens, requester can see why).
router.post('/', requireAuth, (req, res) => {
  if (req.session.user.role === 'master') {
    return res.status(400).json({ error: 'Master can delete records directly - no request needed.' });
  }
  const v = validate(req.body, {
    entity_type: { type: 'enum', required: true, values: ['bank', 'report', 'attachment', 'purchase_order', 'po_attachment'] },
    entity_id: { type: 'int', required: true, min: 1 },
    reason: { type: 'string', required: true, max: LIMITS.reason },
    assigned_to: { type: 'int', min: 1 }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { entity_type, entity_id, reason } = v.values;

  // The reviewer must be an active account with approver rights; without an
  // explicit choice the request goes to master, like before. The requester
  // can never review their own request.
  let assignedTo = v.values.assigned_to || null;
  if (assignedTo) {
    const target = db.prepare('SELECT id, username, role, status FROM users WHERE id = ?').get(assignedTo);
    const targetRoles = target ? getEffectiveRoles(target) : [];
    if (!target || target.status !== 'active' || !(targetRoles.includes('master') || targetRoles.includes('approver'))) {
      return res.status(400).json({ error: 'Choose a reviewer with approver rights.' });
    }
    if (assignedTo === req.session.user.id) {
      return res.status(400).json({ error: 'You cannot assign a delete request to yourself - choose another reviewer.' });
    }
  } else {
    const master = db.prepare(`SELECT id FROM users WHERE role = 'master' AND status = 'active' ORDER BY id LIMIT 1`).get();
    assignedTo = master ? master.id : null;
  }

  let label = null;
  if (entity_type === 'bank') {
    const row = db.prepare('SELECT name FROM banks WHERE id = ?').get(entity_id);
    label = row && row.name;
  } else if (entity_type === 'report') {
    const row = db.prepare('SELECT title FROM reports WHERE id = ?').get(entity_id);
    label = row && row.title;
  } else if (entity_type === 'attachment') {
    const row = db.prepare('SELECT original_name FROM attachments WHERE id = ?').get(entity_id);
    label = row && row.original_name;
  } else if (entity_type === 'purchase_order') {
    const row = db.prepare('SELECT po_number FROM purchase_orders WHERE id = ?').get(entity_id);
    label = row && (row.po_number || `PO #${entity_id}`);
  } else if (entity_type === 'po_attachment') {
    const row = db.prepare('SELECT original_name FROM po_attachments WHERE id = ?').get(entity_id);
    label = row && row.original_name;
  }
  if (!label) return res.status(404).json({ error: 'That record no longer exists.' });

  const existingPending = db.prepare(
    `SELECT id FROM delete_requests WHERE entity_type = ? AND entity_id = ? AND status = 'pending'`
  ).get(entity_type, entity_id);
  if (existingPending) {
    return res.status(409).json({ error: 'A delete request for this record is already pending.' });
  }

  const info = db.prepare(
    `INSERT INTO delete_requests (entity_type, entity_id, entity_label, reason, requested_by, assigned_to) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(entity_type, entity_id, label, reason.trim(), req.session.user.id, assignedTo);

  const assignee = assignedTo ? db.prepare('SELECT username FROM users WHERE id = ?').get(assignedTo) : null;
  logAction(req, 'request_delete', entity_type, entity_id, `Requested deletion of ${entity_type} "${label}"${assignee ? ` (assigned to ${assignee.username})` : ''}: ${reason}`);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

// Master sees every request; normal users see their own requests and the
// ones assigned to them for review.
router.get('/', requireAuth, (req, res) => {
  const { status, requested_by } = req.query;
  let sql = `SELECT d.*, u.username AS requested_by_name, r.username AS reviewed_by_name,
                    a.username AS assigned_to_name
             FROM delete_requests d
             JOIN users u ON u.id = d.requested_by
             LEFT JOIN users r ON r.id = d.reviewed_by
             LEFT JOIN users a ON a.id = d.assigned_to
             WHERE 1=1`;
  const params = [];
  if (req.session.user.role !== 'master') {
    sql += ' AND (d.requested_by = ? OR d.assigned_to = ?)';
    params.push(req.session.user.id, req.session.user.id);
  } else if (requested_by) {
    // Master only: filter to one team member's own requests (used by the
    // per-user report view).
    sql += ' AND d.requested_by = ?';
    params.push(requested_by);
  }
  if (status) {
    sql += ' AND d.status = ?';
    params.push(status);
  }
  sql += ' ORDER BY d.requested_at DESC';
  const requests = db.prepare(sql).all(...params);
  res.json({ requests });
});

// The requester can still fix the reason while the request is pending.
router.put('/:id', requireAuth, (req, res) => {
  const request = db.prepare('SELECT * FROM delete_requests WHERE id = ?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'Request not found.' });
  if (request.requested_by !== req.session.user.id) {
    return res.status(403).json({ error: 'Only the person who raised the request can edit it.' });
  }
  if (request.status !== 'pending') {
    return res.status(409).json({ error: 'This request has already been reviewed and can no longer be changed.' });
  }
  const v = validate(req.body, { reason: { type: 'string', required: true, max: LIMITS.reason } });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  db.prepare('UPDATE delete_requests SET reason = ? WHERE id = ?').run(v.values.reason.trim(), request.id);
  logAction(req, 'update_delete_request', request.entity_type, request.entity_id, `Updated reason of delete request for "${request.entity_label}": ${v.values.reason}`);
  res.json({ ok: true });
});

// After a rejection the requester is shown the reviewer's message with the
// details; accepting it closes the message. Nothing else changes - the
// record stays exactly as it was.
router.post('/:id/acknowledge', requireAuth, (req, res) => {
  const request = db.prepare('SELECT * FROM delete_requests WHERE id = ?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'Request not found.' });
  if (request.requested_by !== req.session.user.id) {
    return res.status(403).json({ error: 'Only the person who raised the request can accept the rejection.' });
  }
  if (request.status !== 'rejected') {
    return res.status(409).json({ error: 'Only a rejected request can be accepted.' });
  }
  db.prepare(`UPDATE delete_requests SET acknowledged_at = datetime('now') WHERE id = ?`).run(request.id);
  logAction(req, 'acknowledge_delete_request', request.entity_type, request.entity_id, `Accepted rejection of delete request for "${request.entity_label}"`);
  res.json({ ok: true });
});

router.post('/:id/approve', requireAuth, (req, res) => {
  const request = db.prepare('SELECT * FROM delete_requests WHERE id = ?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'Request not found.' });
  if (!canReview(req.session.user, request)) {
    return res.status(403).json({ error: 'Only master or the approver this request is assigned to can review it.' });
  }
  if (request.status !== 'pending') return res.status(409).json({ error: 'This request has already been reviewed.' });

  // Perform the actual deletion now that master has approved it.
  if (request.entity_type === 'bank') {
    const reportCount = db.prepare('SELECT COUNT(*) AS c FROM reports WHERE bank_id = ?').get(request.entity_id).c;
    if (reportCount > 0) {
      return res.status(409).json({ error: `Cannot approve: this bank still has ${reportCount} report(s) attached.` });
    }
    db.prepare('DELETE FROM banks WHERE id = ?').run(request.entity_id);
  } else if (request.entity_type === 'report') {
    const attachments = db.prepare('SELECT * FROM attachments WHERE report_id = ?').all(request.entity_id);
    attachments.forEach(a => {
      const p = safeStoredPath(UPLOAD_DIR, a.stored_name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });
    db.prepare('DELETE FROM attachments WHERE report_id = ?').run(request.entity_id);
    db.prepare('DELETE FROM reports WHERE id = ?').run(request.entity_id);
  } else if (request.entity_type === 'attachment') {
    const attachment = db.prepare('SELECT * FROM attachments WHERE id = ?').get(request.entity_id);
    if (attachment) {
      const p = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
      db.prepare('DELETE FROM attachments WHERE id = ?').run(request.entity_id);
    }
  } else if (request.entity_type === 'purchase_order') {
    const poAttachments = db.prepare('SELECT * FROM po_attachments WHERE po_id = ?').all(request.entity_id);
    poAttachments.forEach(a => {
      const p = safeStoredPath(UPLOAD_DIR, a.stored_name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });
    db.prepare('DELETE FROM po_attachments WHERE po_id = ?').run(request.entity_id);
    db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(request.entity_id);
  } else if (request.entity_type === 'po_attachment') {
    const attachment = db.prepare('SELECT * FROM po_attachments WHERE id = ?').get(request.entity_id);
    if (attachment) {
      const p = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
      db.prepare('DELETE FROM po_attachments WHERE id = ?').run(request.entity_id);
    }
  }

  db.prepare(
    `UPDATE delete_requests SET status = 'approved', reviewed_by = ?, review_comment = ?, reviewed_at = datetime('now') WHERE id = ?`
  ).run(req.session.user.id, safeComment(req.body.comment), request.id);

  logAction(req, 'approve_delete_request', request.entity_type, request.entity_id, `Approved deletion of "${request.entity_label}"`);
  res.json({ ok: true });
});

router.post('/:id/reject', requireAuth, (req, res) => {
  const request = db.prepare('SELECT * FROM delete_requests WHERE id = ?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'Request not found.' });
  if (!canReview(req.session.user, request)) {
    return res.status(403).json({ error: 'Only master or the approver this request is assigned to can review it.' });
  }
  if (request.status !== 'pending') return res.status(409).json({ error: 'This request has already been reviewed.' });

  db.prepare(
    `UPDATE delete_requests SET status = 'rejected', reviewed_by = ?, review_comment = ?, reviewed_at = datetime('now') WHERE id = ?`
  ).run(req.session.user.id, safeComment(req.body.comment), request.id);

  logAction(req, 'reject_delete_request', request.entity_type, request.entity_id, `Rejected deletion of "${request.entity_label}"`);
  res.json({ ok: true });
});

module.exports = router;
