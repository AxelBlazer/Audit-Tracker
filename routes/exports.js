const express = require('express');
const path = require('path');
const db = require('../db/database');
const { requireAuth, logAction } = require('../middleware/auth');
const ZipWriter = require('../lib/zipWriter');
const { readStoredFileSync, safeStoredPath } = require('../lib/fileVault');
const { createLimiter } = require('../lib/rateLimit');

const router = express.Router();
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');

const PO_STATUS_LABELS = { sent: 'Sent', received: 'Received', pending: 'Pending', in_progress: 'In progress' };

// Exports bundle entire files into memory synchronously, so they are
// rate-limited per user (and the PO zip has a total-size guard below) -
// unlimited exports are an easy CPU/memory denial-of-service for any
// signed-in account.
const exportLimiter = createLimiter({
  windowMs: 60 * 60 * 1000,
  max: 20,
  message: 'Too many exports. Try again later, or narrow the financial-year filter.'
});
const MAX_PO_EXPORT_BYTES = 1536 * 1024 * 1024; // 1.5 GB of attachment bytes

function exportRateLimited(req, res) {
  const key = `export:${req.session.user.id}`;
  const verdict = exportLimiter.check(key);
  if (!verdict.ok) {
    res.setHeader('Retry-After', verdict.retryAfter);
    res.status(429).json({ error: verdict.message });
    return true;
  }
  exportLimiter.hit(key);
  return false;
}

function csvEscape(value) {
  let s = value === null || value === undefined ? '' : String(value);
  // Spreadsheet formula / DDE injection: a cell whose text (after any
  // leading spaces) starts with = + - @ (or a tab/CR/|/% trick) is executed
  // as a formula when the CSV is opened in Excel. Prefix those with a
  // single quote so Excel/LibreOffice treat the cell as inert text.
  if (/^[ \t]*[=+\-@|%]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

// Makes a string safe to use as a zip folder/file name on any OS (no
// \ / : * ? " < > | control characters), trims the result, and falls
// back to a placeholder if that leaves nothing usable.
function sanitizeName(name) {
  const cleaned = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || 'Untitled';
}

// Guarantees every folder name used in one export is unique, appending
// " (2)", " (3)", ... on a repeat - two banks/POs that happen to share a
// display name must not land in the same folder.
function uniqueNamer() {
  const used = new Map();
  return (name) => {
    const base = sanitizeName(name);
    const count = (used.get(base) || 0) + 1;
    used.set(base, count);
    return count === 1 ? base : `${base} (${count})`;
  };
}

// Reads an uploaded file off disk for bundling into a zip. Returns null
// (rather than throwing) if the row's file is missing from UPLOAD_DIR, so
// one missing attachment never fails the whole export - the caller notes
// it instead.
function readUploadedFile(storedName) {
  try {
    // Transparently decrypts vault-encrypted uploads; plaintext legacy
    // files are returned as-is.
    const p = safeStoredPath(UPLOAD_DIR, storedName);
    return p ? readStoredFileSync(p) : null;
  } catch (e) {
    return null;
  }
}

const XlsxWriter = require('../lib/xlsxWriter');

// One row per bank: bank details, its most recent purchase order, and the
// latest status of each report type. The six core audit types each get a
// status column AND a follow-up status column (any report_type containing
// the core name plus "follow up" lands there, whatever its exact wording),
// with 2nd-round columns for VAPT and IS, one "Other Reports" column for
// any non-standard type, and the newest report remark at the end.
const CORE_REPORT_TYPES = ['VAPT', 'IS', 'GAP', 'SAR', 'Mobile App', 'Website'];

// Which columns each core type gets, in display order: round 1 (report +
// follow-up) first, then round 2 (2nd report + 2nd follow-up). The 2nd-round
// columns that never had data in practice (GAP/SAR/Mobile App) and the whole
// Website follow-up are dropped, per the team's request.
const TYPE_COLUMNS = {
  'VAPT': ['Report Status', 'Follow-Up Status', '2nd Round Status', '2nd Follow-Up Status'],
  'IS': ['Report Status', 'Follow-Up Status', '2nd Round Status', '2nd Follow-Up Status'],
  'GAP': ['Report Status', 'Follow-Up Status'],
  'SAR': ['Report Status', 'Follow-Up Status'],
  'Mobile App': ['Report Status', 'Follow-Up Status'],
  'Website': ['Report Status', 'Follow-Up Status']
};

function columnForReportType(type) {
  const t = String(type || '').trim();
  const low = t.toLowerCase();
  const isFollowUp = /follow[\s-]*up/i.test(t);
  for (const core of CORE_REPORT_TYPES) {
    const coreLow = core.toLowerCase();
    if (isFollowUp ? low.includes(coreLow) : low === coreLow) {
      return isFollowUp ? `${core} Follow-Up` : core;
    }
  }
  return 'Other';
}

const BANK_STATUS_LABELS = { pending: 'Not scheduled', schedule: 'Schedule', ongoing: 'Ongoing', done: 'Done' };

const REPORT_HEADERS = [
  'Sr No', 'Level of Bank', 'Bank Name',
  'PO Status', 'PO Sent Date', 'PO Received Date', 'Audit Status',
  ...CORE_REPORT_TYPES.flatMap(c => TYPE_COLUMNS[c].map(s => `${c} ${s}`)),
  'Other Reports',
  'Remarks'
];

function buildReportRows(banks, allBanks, allReports, latestPoStmt, fy, duplicateNames) {
  const forBank = (b) => {
    if (!fy || !duplicateNames.has(b.name)) return allReports.filter(r => r.bank_id === b.id);
    return allReports.filter(r => r.financial_year === fy
      && (r.bank_id === b.id || allBanks.some(x => x.name === b.name && x.id === r.bank_id)));
  };

  const asOf = (ts) => {
    const s = String(ts || '');
    const parts = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return parts ? `${parts[3]}-${parts[2]}-${parts[1]}` : s.slice(0, 10);
  };
  const colSpec = [];
  for (const c of CORE_REPORT_TYPES) {
    for (const suffix of TYPE_COLUMNS[c]) {
      const isFollowUp = suffix.includes('Follow-Up');
      colSpec.push({
        key: isFollowUp ? `${c} Follow-Up` : c,
        fromEnd: suffix.startsWith('2nd') ? 2 : 1
      });
    }
  }

  return banks.map((b, idx) => {
    const bankReports = forBank(b);
    const poFy = fy && duplicateNames.has(b.name) ? fy : null;
    const po = latestPoStmt.get(b.id, poFy, poFy);

    const cells = new Map();
    let otherLatest = '';
    let latestRemark = '';
    (bankReports).forEach(r => {
      const col = columnForReportType(r.report_type);
      if (col === 'Other') {
        const type = String(r.report_type || 'Untitled').trim();
        otherLatest = `${type}: ${r.status} (${asOf(r.updated_at)})`;
      } else {
        if (!cells.has(col)) cells.set(col, []);
        cells.get(col).push(`${r.status} (${asOf(r.updated_at)})`);
      }
      if (r.remark && String(r.remark).trim()) latestRemark = String(r.remark).trim();
    });

    const pick = (key, fromEnd) => {
      const list = cells.get(key) || [];
      return list.length >= fromEnd ? list[list.length - fromEnd] : '-';
    };

    return [
      idx + 1,
      b.code || '',
      b.name,
      po ? po.status : '',
      po ? asOf(po.date_sent) : '',
      po ? asOf(po.date_received) : '',
      BANK_STATUS_LABELS[b.status] || b.status || '',
      ...colSpec.map(s => pick(s.key, s.fromEnd)),
      otherLatest || '-',
      latestRemark || b.notes || ''
    ];
  });
}

// One workbook: "All Years" plus one sheet per financial year. Each sheet
// groups BANKS by their financial year, but shows every report and PO of
// those banks regardless of the year the record itself was filed under -
// a report for a 2025-26 bank must not vanish because it was entered while
// the 2026-27 form was open (and vice versa).
router.get('/financial-year', requireAuth, (req, res) => {
  if (exportRateLimited(req, res)) return;
  const banks = db.prepare('SELECT * FROM banks ORDER BY name').all();
  const allReports = db.prepare('SELECT bank_id, report_type, status, remark, financial_year, updated_at FROM reports ORDER BY updated_at ASC').all();
  const latestPoStmt = db.prepare('SELECT * FROM purchase_orders WHERE bank_id = ? AND (? IS NULL OR financial_year = ?) ORDER BY created_at DESC LIMIT 1');

  const years = [...new Set([...banks.map(b => b.financial_year), ...allReports.map(r => r.financial_year)].filter(Boolean))].sort();

  const nameCounts = new Map();
  banks.forEach(b => nameCounts.set(b.name, (nameCounts.get(b.name) || 0) + 1));
  const duplicateNames = new Set([...nameCounts].filter(([, c]) => c > 1).map(([n]) => n));

  const workbook = new XlsxWriter();
  workbook.addSheet('All Years', [REPORT_HEADERS, ...buildReportRows(banks, banks, allReports, latestPoStmt, null, duplicateNames)]);
  years.forEach(fy => {
    const fyBanks = banks.filter(b => b.financial_year === fy);
    workbook.addSheet(fy, [REPORT_HEADERS, ...buildReportRows(fyBanks, banks, allReports, latestPoStmt, fy, duplicateNames)]);
  });

  logAction(req, 'export_financial_year_report', 'export', null, `Exported financial year workbook (${years.length} year sheets)`);

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="audit-report.xlsx"');
  res.send(workbook.toBuffer());
});

// One row per purchase order in summary.csv, plus - for every PO that has
// uploaded attachments - a folder holding the actual files, bundled
// together in one .zip. No hyperlinks: the real files are right there
// inside the download, so opening the zip is enough, nothing needs to be
// fetched separately or sent after the fact.
router.get('/purchase-orders', requireAuth, (req, res) => {
  if (exportRateLimited(req, res)) return;
  const { fy } = req.query;
  // fy lands in the Content-Disposition filename below - keep it to a
  // header-safe charset/length so it can't break or inject headers.
  const safeFy = String(fy || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 50);

  const orders = db.prepare(
    `SELECT p.*, b.name AS bank_name, b.code AS bank_code, u.username AS created_by_name
     FROM purchase_orders p
     JOIN banks b ON b.id = p.bank_id
     JOIN users u ON u.id = p.created_by
     WHERE (? IS NULL OR p.financial_year = ?)
     ORDER BY b.name, p.created_at DESC`
  ).all(fy || null, fy || null);

  const attachmentsByPo = new Map();
  if (orders.length) {
    const ids = orders.map(o => o.id);
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT po_id, id, original_name, stored_name, filesize FROM po_attachments WHERE po_id IN (${placeholders}) ORDER BY uploaded_at ASC`
    ).all(...ids);
    // The zip is assembled fully in memory: refuse absurd totals instead
    // of trying (and taking the process down with it). Narrow by fy.
    const totalBytes = rows.reduce((sum, r) => sum + (r.filesize || 0), 0);
    if (totalBytes > MAX_PO_EXPORT_BYTES) {
      return res.status(413).json({ error: 'These attachments are too large to export in one zip. Export a single financial year at a time.' });
    }
    rows.forEach(a => {
      if (!attachmentsByPo.has(a.po_id)) attachmentsByPo.set(a.po_id, []);
      attachmentsByPo.get(a.po_id).push(a);
    });
  }

  const headers = [
    'Sr No', 'Bank Name', 'Level of Bank', 'PO Number', 'Audit Type(s)',
    'Status', 'Date Sent', 'Date Received', 'Financial Year', 'Notes',
    'Added By', 'Added On', 'Attachments Folder'
  ];
  const lines = [headers.map(csvEscape).join(',')];

  const zip = new ZipWriter();
  const folderName = uniqueNamer();
  const missing = [];

  orders.forEach((p, idx) => {
    const attachments = attachmentsByPo.get(p.id) || [];
    const hasFiles = attachments.length > 0;
    const thisFolder = hasFiles
      ? `${sanitizeName(p.bank_name)} - PO ${sanitizeName(p.po_number || p.id)}`
      : '';
    const uniqueFolder = hasFiles ? folderName(thisFolder) : '';

    lines.push([
      idx + 1, p.bank_name, p.bank_code || '', p.po_number || '', p.audit_type || '',
      PO_STATUS_LABELS[p.status] || p.status, p.date_sent || '', p.date_received || '',
      p.financial_year || '', p.notes || '', p.created_by_name, p.created_at,
      uniqueFolder
    ].map(csvEscape).join(','));

    attachments.forEach(a => {
      const content = readUploadedFile(a.stored_name);
      if (content) {
        zip.addFile(`${uniqueFolder}/${sanitizeName(a.original_name)}`, content);
      } else {
        missing.push(`${uniqueFolder}/${a.original_name}`);
      }
    });
  });

  if (missing.length) {
    zip.addFile('_missing_files.txt',
      Buffer.from('These attachments are recorded but their file could not be found on the server:\r\n' + missing.join('\r\n')));
  }

  zip.addFile('summary.csv', Buffer.from('\uFEFF' + lines.join('\r\n')));

  logAction(req, 'export_purchase_orders', 'export', null, `Exported purchase order report${fy ? ' for ' + fy : ' (all years)'} with attachments`);

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="purchase-orders-${safeFy || 'all-years'}.zip"`);
  res.send(zip.toBuffer());
});

module.exports = router;
