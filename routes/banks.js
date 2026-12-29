const express = require('express');
const db = require('../db/database');
const { requireAuth, requireRole, logAction } = require('../middleware/auth');
const { validate, likeTerm, LIMITS } = require('../lib/validate');

const BANK_FIELDS = {
  name: { type: 'string', required: true, max: LIMITS.bankName },
  code: { type: 'string', max: LIMITS.bankCode },
  address: { type: 'string', max: LIMITS.longText },
  contact_person: { type: 'string', max: LIMITS.fullName },
  contact_email: { type: 'string', max: 200 },
  contact_phone: { type: 'string', max: 60 },
  notes: { type: 'string', max: LIMITS.notes },
  // Charset-restricted (e.g. "2025-26"): FY values are rendered into
  // <option> values and export filenames downstream, so no markup/quotes.
  financial_year: { type: 'string', required: true, max: LIMITS.financialYear, pattern: /^[A-Za-z0-9][A-Za-z0-9 .()\-_/]{0,19}$/ },
  audit_report_types: { type: 'string', max: LIMITS.shortText },
};

const BANK_UPDATE_FIELDS = Object.fromEntries(
  Object.entries(BANK_FIELDS).map(([key, rule]) => [key, { ...rule, required: false }])
);

const router = express.Router();

function parseTypes(raw) {
  return (raw || '').split(',').map(t => t.trim()).filter(Boolean);
}

// A bank's Report status isn't stored - it's derived from Audit status and
// (only once Audit status reaches "done") its reports, each time it's read:
// - Audit status "pending" (Not scheduled)  -> Report status "not_scheduled" (Not started)
// - Audit status "schedule" or "ongoing"     -> Report status "ongoing"
//   (the audit itself isn't finished yet, so there's nothing useful to
//   check in the report data - it just mirrors "something is happening")
// - Audit status "done" -> actually look at the reports:
//   if the bank has specific audit report types selected (e.g. "VAPT, IS"),
//   only reports of those types count. Every one of those types needs at
//   least one report, and every report of those types needs to be
//   "closed", for Report status to read "done" - any other report type
//   the bank might also have is optional and never affects this. If the
//   bank hasn't selected any types, every report counts (the original,
//   type-agnostic rule) so existing banks keep working unchanged. Either
//   way, falling short of that reads "ongoing" (the audit was marked done,
//   but its reports haven't actually caught up yet).
function computeReportStatus(bank, reportsForBank) {
  if (bank.status === 'pending') return 'not_scheduled';
  if (bank.status === 'schedule' || bank.status === 'ongoing') return 'ongoing';

  const required = parseTypes(bank.audit_report_types);
  if (required.length === 0) {
    if (reportsForBank.length === 0) return 'ongoing';
    return reportsForBank.every(r => r.status === 'closed') ? 'done' : 'ongoing';
  }

  const allFulfilled = required.every(type => {
    const matching = reportsForBank.filter(r => (r.report_type || '').trim().toLowerCase() === type.toLowerCase());
    return matching.length > 0 && matching.every(r => r.status === 'closed');
  });
  return allFulfilled ? 'done' : 'ongoing';
}

// Attaches report_status to each bank, using a bank_id -> reports map so
// the caller only needs one extra query for the whole list/page rather
// than one per bank.
function withReportStatus(banks, reportsByBank) {
  return banks.map(b => ({ ...b, report_status: computeReportStatus(b, reportsByBank.get(b.id) || []) }));
}

function loadReportsByBank(bankIds) {
  const map = new Map();
  if (!bankIds.length) return map;
  const placeholders = bankIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT bank_id, report_type, status FROM reports WHERE bank_id IN (${placeholders})`).all(...bankIds);
  rows.forEach(r => {
    if (!map.has(r.bank_id)) map.set(r.bank_id, []);
    map.get(r.bank_id).push(r);
  });
  return map;
}

router.get('/', requireAuth, (req, res) => {
  const { status, q, fy, page, page_size } = req.query;
  let where = ' WHERE 1=1';
  const params = [];
  if (status) {
    where += ' AND b.status = ?';
    params.push(status);
  }
  if (fy) {
    where += ' AND b.financial_year = ?';
    params.push(fy);
  }
  if (q) {
    where += " AND (b.name LIKE ? ESCAPE '\\' OR b.code LIKE ? ESCAPE '\\')";
    params.push(likeTerm(q), likeTerm(q));
  }
  const baseSql = `SELECT b.*, u.username AS created_by_name,
             (SELECT COUNT(*) FROM purchase_orders p WHERE p.bank_id = b.id) AS po_count
             FROM banks b JOIN users u ON u.id = b.created_by${where}`;

  // Pagination is opt-in: only kicks in when the caller passes page/page_size
  // (the main Bank list screen does). Internal callers that just want the
  // full list (the bank dropdown when creating a report, a bank's own
  // report list, etc.) keep getting everything, unchanged.
  if (page || page_size) {
    const total = db.prepare(`SELECT COUNT(*) AS c FROM banks b${where}`).get(...params).c;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(page_size, 10) || 20));
    const offset = (pageNum - 1) * pageSize;
    const banks = db.prepare(`${baseSql} ORDER BY b.created_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
    const reportsByBank = loadReportsByBank(banks.map(b => b.id));
    return res.json({ banks: withReportStatus(banks, reportsByBank), total, page: pageNum, page_size: pageSize });
  }

  const banks = db.prepare(`${baseSql} ORDER BY b.created_at DESC`).all(...params);
  const reportsByBank = loadReportsByBank(banks.map(b => b.id));
  res.json({ banks: withReportStatus(banks, reportsByBank) });
});

router.get('/:id', requireAuth, (req, res) => {
  const bank = db.prepare(
    `SELECT b.*, u.username AS created_by_name FROM banks b JOIN users u ON u.id = b.created_by WHERE b.id = ?`
  ).get(req.params.id);
  if (!bank) return res.status(404).json({ error: 'Bank not found.' });
  const reportsByBank = loadReportsByBank([bank.id]);
  res.json({ bank: withReportStatus([bank], reportsByBank)[0] });
});

// Only master can ADD, EDIT or DELETE a bank - including Level-1 banks
// (no Edit option is shown to non-master users in the bank list).
// Everyone else has read-only access (list + click-through detail) via
// the GET routes above, plus the Audit status update below, which every
// signed-in user may do. The Level-1 exception applies only to report
// status in Report data (see routes/reports.js).
router.post('/', requireAuth, requireRole('master'), (req, res) => {
  const v = validate(req.body, BANK_FIELDS);
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const f = v.values;
  const info = db.prepare(
    `INSERT INTO banks (name, code, address, contact_person, contact_email, contact_phone, notes, financial_year, audit_report_types, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(f.name, f.code || null, f.address || null, f.contact_person || null, f.contact_email || null,
    f.contact_phone || null, f.notes || null, f.financial_year, f.audit_report_types || null, req.session.user.id);

  logAction(req, 'create_bank', 'bank', Number(info.lastInsertRowid), `Added bank "${f.name}" (FY ${f.financial_year})`);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/:id', requireAuth, requireRole('master'), (req, res) => {
  const bank = db.prepare('SELECT * FROM banks WHERE id = ?').get(req.params.id);
  if (!bank) return res.status(404).json({ error: 'Bank not found.' });

  const v = validate(req.body, BANK_UPDATE_FIELDS);
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const f = v.values;
  const field = (key) => Object.prototype.hasOwnProperty.call(req.body, key) ? f[key] : bank[key];
  if (!String(field('name')).trim()) return res.status(400).json({ error: 'Bank name cannot be empty.' });
  if (!String(field('financial_year')).trim()) return res.status(400).json({ error: 'Financial year cannot be empty.' });
  db.prepare(
    `UPDATE banks SET name = ?, code = ?, address = ?, contact_person = ?, contact_email = ?, contact_phone = ?, notes = ?, financial_year = ?, audit_report_types = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(
    field('name'), field('code') || null, field('address') || null,
    field('contact_person') || null, field('contact_email') || null,
    field('contact_phone') || null, field('notes') || null,
    field('financial_year'), field('audit_report_types') || null,
    bank.id
  );

  logAction(req, 'update_bank', 'bank', bank.id, `Updated bank "${bank.name}"`);
  res.json({ ok: true });
});

// Every signed-in user (maker/checker/approver, not just master) can move
// a bank's Audit status along - this is a day-to-day workflow action, not
// a bank-management one.
router.put('/:id/status', requireAuth, (req, res) => {
  const { status } = req.body;
  if (!['pending', 'schedule', 'ongoing', 'done'].includes(status)) {
    return res.status(400).json({ error: 'Status must be pending, schedule, ongoing or done.' });
  }
  const bank = db.prepare('SELECT * FROM banks WHERE id = ?').get(req.params.id);
  if (!bank) return res.status(404).json({ error: 'Bank not found.' });

  db.prepare(`UPDATE banks SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(status, bank.id);
  logAction(req, 'update_bank_status', 'bank', bank.id, `Set bank "${bank.name}" to ${status}`);
  res.json({ ok: true });
});

// Master deletes directly. Anyone else must go through a delete request
// (handled in routes/deleteRequests.js) that the master approves.
router.delete('/:id', requireAuth, requireRole('master'), (req, res) => {
  const bank = db.prepare('SELECT * FROM banks WHERE id = ?').get(req.params.id);
  if (!bank) return res.status(404).json({ error: 'Bank not found.' });

  const reportCount = db.prepare('SELECT COUNT(*) AS c FROM reports WHERE bank_id = ?').get(bank.id).c;
  if (reportCount > 0) {
    return res.status(409).json({ error: `This bank has ${reportCount} report(s) attached. Delete or reassign those reports first.` });
  }

  db.prepare('DELETE FROM banks WHERE id = ?').run(bank.id);
  logAction(req, 'delete_bank', 'bank', bank.id, `Deleted bank "${bank.name}"`);
  res.json({ ok: true });
});

module.exports = router;
