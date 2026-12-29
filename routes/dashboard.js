const express = require('express');
const db = require('../db/database');
const { requireAuth } = require('../middleware/auth');
const { SQLITE_LOCAL_DATE, SQLITE_LOCAL_NOW } = require('../lib/timezone');

const router = express.Router();

router.get('/stats', requireAuth, (req, res) => {
  const { fy } = req.query;
  // fy omitted/empty = "all years" overview, matching every other FY
  // filter in the app (no selection = everything, unfiltered).
  const bankWhere = fy ? ` WHERE financial_year = ?` : '';
  const reportWhere = fy ? ` WHERE financial_year = ?` : '';
  const poWhere = fy ? ` WHERE financial_year = ?` : '';
  const bankParams = fy ? [fy] : [];
  const reportParams = fy ? [fy] : [];
  const poParams = fy ? [fy] : [];

  const totalBanks = db.prepare(`SELECT COUNT(*) AS c FROM banks${bankWhere}`).get(...bankParams).c;
  const totalReports = db.prepare(`SELECT COUNT(*) AS c FROM reports${reportWhere}`).get(...reportParams).c;
  const totalPOs = db.prepare(`SELECT COUNT(*) AS c FROM purchase_orders${poWhere}`).get(...poParams).c;
  const poAwaitingReceipt = db.prepare(
    `SELECT COUNT(*) AS c FROM purchase_orders WHERE status = 'sent'${fy ? ' AND financial_year = ?' : ''}`
  ).get(...poParams).c;

  const reportsByStatus = db.prepare(
    `SELECT status, COUNT(*) AS count FROM reports${reportWhere} GROUP BY status`
  ).all(...reportParams);

  const recentReports = db.prepare(
    `SELECT r.id, r.title, r.status, r.updated_at, r.financial_year, b.name AS bank_name
     FROM reports r JOIN banks b ON b.id = r.bank_id
     ${fy ? 'WHERE r.financial_year = ?' : ''}
     ORDER BY r.updated_at DESC LIMIT 8`
  ).all(...reportParams);

  const payload = {
    total_banks: totalBanks,
    total_reports: totalReports,
    total_purchase_orders: totalPOs,
    po_awaiting_receipt: poAwaitingReceipt,
    reports_by_status: reportsByStatus,
    recent_reports: recentReports,
    financial_year: fy || null
  };

  if (req.session.user.role === 'master') {
    payload.pending_delete_requests = db.prepare(
      `SELECT COUNT(*) AS c FROM delete_requests WHERE status = 'pending'`
    ).get().c;
    payload.total_users = db.prepare(`SELECT COUNT(*) AS c FROM users WHERE role != 'master'`).get().c;
    payload.actions_today = db.prepare(
      `SELECT COUNT(*) AS c FROM audit_log WHERE ${SQLITE_LOCAL_DATE} = ${SQLITE_LOCAL_NOW}`
    ).get().c;
  } else {
    payload.my_pending_requests = db.prepare(
      `SELECT COUNT(*) AS c FROM delete_requests WHERE status = 'pending' AND (requested_by = ? OR assigned_to = ?)`
    ).get(req.session.user.id, req.session.user.id).c;
    payload.my_activity_today = db.prepare(
      `SELECT (
         (SELECT COUNT(*) FROM activity_entries WHERE user_id = ? AND activity_date = ${SQLITE_LOCAL_NOW})
         +
         (SELECT COUNT(*) FROM audit_log WHERE user_id = ? AND ${SQLITE_LOCAL_DATE} = ${SQLITE_LOCAL_NOW} AND action NOT IN ('login','logout'))
       ) AS c`
    ).get(req.session.user.id, req.session.user.id).c;
  }

  res.json(payload);
});

// Distinct financial years actually present across banks/reports/POs, for
// building the dashboard's year picker without hardcoding a range.
router.get('/financial-years', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT financial_year FROM banks WHERE financial_year IS NOT NULL
    UNION
    SELECT financial_year FROM reports WHERE financial_year IS NOT NULL
    UNION
    SELECT financial_year FROM purchase_orders WHERE financial_year IS NOT NULL
    ORDER BY financial_year DESC
  `).all();
  res.json({ financial_years: rows.map(r => r.financial_year) });
});

module.exports = router;
