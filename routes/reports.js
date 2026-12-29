const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const db = require('../db/database');
const { requireAuth, requireRole, logAction, isLevel1Report } = require('../middleware/auth');
const { validate, LIMITS } = require('../lib/validate');
const { createUploadStorage, isEncryptedSync, createDecryptStream, sanitizeOriginalName, safeStoredPath } = require('../lib/fileVault');
const { previewInfo, withPreviewInfo } = require('../lib/previewTypes');
const { serveAttachmentPreview } = require('../lib/attachmentPreview');
const { pipeline } = require('stream');

const MAX_FILES_PER_UPLOAD = 50;
const SAFE_EXTENSIONS = /\.(pdf|docx?|xlsx?|pptx?|txt|csv|rtf|odt|ods|odp|jpe?g|png|gif|webp|bmp|svg|zip|7z|rar|eml|msg)$/i;

const router = express.Router();

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Uploads are AES-256-GCM encrypted as they stream to disk (see
// lib/fileVault.js); multer still reports the plaintext size, which is
// what the DB stores. Set ENCRYPT_UPLOADS=0 in .env to opt out.
const storage = createUploadStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const unique = crypto.randomBytes(8).toString('hex');
    const ext = path.extname(file.originalname);
    // Only known document/archive/image extensions keep their suffix;
    // anything else is stored without one. The random prefix already makes
    // path traversal impossible, this just avoids odd/executable suffixes.
    const safeExt = SAFE_EXTENSIONS.test(ext) ? ext.slice(0, 10) : '';
    cb(null, `${Date.now()}-${unique}${safeExt}`);
  }
});
const upload = multer({
  storage,
  // Configurable via MAX_UPLOAD_MB in .env - defaults to 2048MB (2GB).
  // See the "Increasing the upload size limit" section in README.md for
  // what else needs to change (reverse proxy config, disk space) if you
  // raise this further.
  limits: {
    fileSize: (parseInt(process.env.MAX_UPLOAD_MB, 10) || 2048) * 1024 * 1024,
    files: MAX_FILES_PER_UPLOAD,
    parts: MAX_FILES_PER_UPLOAD + 20,
    fields: 20,
    fieldSize: 256 * 1024
  }
});

// Financial years are short labels like "2025-26". Restrict the charset so
// a value can never carry markup/quotes into option lists, filenames or
// spreadsheets downstream.
const FY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .()\-_/]{0,19}$/;

// Deletes files multer already wrote for a request that is being rejected,
// so error paths (unknown report/bank, too many files...) can't be used to
// quietly fill the disk with orphaned uploads.
function removeUploadedFiles(files) {
  (files || []).forEach(f => {
    const p = f.filename ? path.join(UPLOAD_DIR, path.basename(f.filename)) : f.path;
    if (p && fs.existsSync(p)) { try { fs.unlinkSync(p); } catch (e) { /* already gone */ } }
  });
}

// Roles allowed to move a report into each status. Master can do anything.
const STATUS_PERMISSIONS = {
  maker: ['draft', 'submitted'],
  checker: ['checked'],
  approver: ['approved', 'rejected', 'closed']
};

router.get('/', requireAuth, (req, res) => {
  const { bank_id, status, created_by, fy, page, page_size } = req.query;
  let where = ' WHERE 1=1';
  const params = [];
  if (bank_id) { where += ' AND r.bank_id = ?'; params.push(bank_id); }
  if (status) { where += ' AND r.status = ?'; params.push(status); }
  if (created_by) { where += ' AND r.created_by = ?'; params.push(created_by); }
  if (fy) { where += ' AND r.financial_year = ?'; params.push(fy); }
  const baseSql = `SELECT r.*, b.name AS bank_name, u.username AS created_by_name
             FROM reports r
             JOIN banks b ON b.id = r.bank_id
             JOIN users u ON u.id = r.created_by${where}`;

  // Same opt-in pagination pattern as /api/banks - only paginates when the
  // caller asks for it (the main Report data screen does); a bank's own
  // report list, the dashboard's "recent reports", etc. keep getting
  // everything unchanged.
  if (page || page_size) {
    const total = db.prepare(`SELECT COUNT(*) AS c FROM reports r${where}`).get(...params).c;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(page_size, 10) || 20));
    const offset = (pageNum - 1) * pageSize;
    const reports = db.prepare(`${baseSql} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
    return res.json({ reports, total, page: pageNum, page_size: pageSize });
  }

  const reports = db.prepare(`${baseSql} ORDER BY r.created_at DESC`).all(...params);
  res.json({ reports });
});

router.get('/:id', requireAuth, (req, res) => {
  const report = db.prepare(
    `SELECT r.*, b.name AS bank_name, b.code AS bank_code FROM reports r JOIN banks b ON b.id = r.bank_id WHERE r.id = ?`
  ).get(req.params.id);
  if (!report) return res.status(404).json({ error: 'Report not found.' });

  const attachments = db.prepare(
    `SELECT a.id, a.original_name, a.filesize, a.uploaded_at, u.username AS uploaded_by_name
     FROM attachments a JOIN users u ON u.id = a.uploaded_by WHERE a.report_id = ? ORDER BY a.uploaded_at DESC`
  ).all(report.id);

  res.json({ report, attachments: attachments.map(withPreviewInfo) });
});

const REPORT_FIELDS = {
  bank_id: { type: 'int', required: true, min: 1 },
  title: { type: 'string', required: true, max: LIMITS.title },
  report_type: { type: 'string', max: LIMITS.reportType },
  description: { type: 'string', max: LIMITS.longText },
  financial_year: { type: 'string', max: LIMITS.financialYear, pattern: FY_PATTERN }
};

router.post('/', requireAuth, (req, res) => {
  const v = validate(req.body, REPORT_FIELDS);
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { bank_id, title, report_type, description, financial_year } = v.values;
  const bank = db.prepare('SELECT id, financial_year FROM banks WHERE id = ?').get(bank_id);
  if (!bank) return res.status(400).json({ error: 'Selected bank does not exist.' });

  // financial_year defaults to the bank's current year, but the client can
  // override it - useful when a bank already has reports spread across
  // more than one year and this new one belongs to an earlier/later one.
  const fy = financial_year || bank.financial_year || null;
  const info = db.prepare(
    `INSERT INTO reports (bank_id, title, report_type, description, financial_year, created_by) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(bank_id, title, report_type || null, description || null, fy, req.session.user.id);

  logAction(req, 'create_report', 'report', Number(info.lastInsertRowid), `Added report "${title}"`);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/:id', requireAuth, (req, res) => {
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'Report not found.' });

  const v = validate(req.body, {
    title: { type: 'string', required: true, max: LIMITS.title },
    report_type: { type: 'string', max: LIMITS.reportType },
    description: { type: 'string', max: LIMITS.longText },
    financial_year: { type: 'string', max: LIMITS.financialYear, pattern: FY_PATTERN }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { title, report_type, description, financial_year } = v.values;
  if (!title) return res.status(400).json({ error: 'Report title cannot be empty.' });
  // but a report can later be moved to a different year on its own (e.g.
  // the bank's current year changed after this report was filed, or it
  // was tagged wrong originally) - independent of the bank's own year.
  let newFy = report.financial_year;
  if (financial_year !== undefined) {
    if (!financial_year || !String(financial_year).trim()) {
      return res.status(400).json({ error: 'Financial year cannot be empty.' });
    }
    newFy = String(financial_year).trim();
  }

  db.prepare(
    `UPDATE reports SET title = ?, report_type = ?, description = ?, financial_year = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(title || report.title, report_type ?? report.report_type, description ?? report.description, newFy, report.id);

  const fyNote = newFy !== report.financial_year ? ` (financial year changed to ${newFy})` : '';
  logAction(req, 'update_report', 'report', report.id, `Updated report "${report.title}"${fyNote}`);
  res.json({ ok: true });
});

router.put('/:id/status', requireAuth, (req, res) => {
  const v = validate(req.body, {
    status: { type: 'enum', required: true, values: ['draft', 'submitted', 'checked', 'approved', 'rejected', 'closed'] },
    remark: { type: 'string', max: LIMITS.remark }
  });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { status, remark } = v.values;
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'Report not found.' });

  // Level-1 banks: a user with ANY role level (maker/checker/approver)
  // may move the report through ANY status. Level > 1 keeps the
  // maker/checker/approver workflow below (master can always do any).
  const bypassRoleCheck = req.session.user.role === 'master' || isLevel1Report(report.id);
  if (!bypassRoleCheck) {
    const userRoles = req.session.user.roles || [req.session.user.role];
    const allowed = new Set();
    userRoles.forEach(r => (STATUS_PERMISSIONS[r] || []).forEach(s => allowed.add(s)));
    if (!allowed.has(status)) {
      return res.status(403).json({ error: `Your role(s) (${userRoles.join(', ')}) cannot set status to "${status}".` });
    }
  }

  db.prepare(`UPDATE reports SET status = ?, remark = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(status, remark || report.remark, report.id);

  logAction(req, 'update_report_status', 'report', report.id, `Report "${report.title}" set to ${status}${remark ? ` - ${remark}` : ''}`);
  res.json({ ok: true });
});

router.delete('/:id', requireAuth, requireRole('master'), (req, res) => {
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'Report not found.' });

  const attachments = db.prepare('SELECT * FROM attachments WHERE report_id = ?').all(report.id);
  attachments.forEach(a => {
    const p = safeStoredPath(UPLOAD_DIR, a.stored_name);
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  });
  db.prepare('DELETE FROM attachments WHERE report_id = ?').run(report.id);
  db.prepare('DELETE FROM reports WHERE id = ?').run(report.id);

  logAction(req, 'delete_report', 'report', report.id, `Deleted report "${report.title}" (and ${attachments.length} attachment(s))`);
  res.json({ ok: true });
});

// --- Attachments ---

// Saves every uploaded file as an attachment of the report and logs each
// one, so the report's activity trail shows exactly what arrived.
function saveAttachments(req, report, files) {
  const insert = db.prepare(
    `INSERT INTO attachments (report_id, original_name, stored_name, filesize, uploaded_by) VALUES (?, ?, ?, ?, ?)`
  );
  const ids = [];
  files.forEach(f => {
    const safeName = sanitizeOriginalName(f.originalname);
    const info = insert.run(report.id, safeName, f.filename, f.size, req.session.user.id);
    ids.push(Number(info.lastInsertRowid));
    logAction(req, 'upload_attachment', 'report', report.id, `Uploaded "${safeName}" to report "${report.title}"`);
  });
  return ids;
}

// Create a report AND upload multiple files in one multipart request -
// what the "Add report" form uses when files are picked there, so the
// user never has to open the report afterwards just to attach files.
// Must be registered before POST /:id/attachments style routes are hit
// with multipart bodies; plain JSON POST / below is unaffected.
router.post('/with-files', requireAuth, upload.array('files', MAX_FILES_PER_UPLOAD), (req, res) => {
  const v = validate(req.body || {}, REPORT_FIELDS);
  if (!v.ok) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ error: v.errors[0] });
  }
  const { bank_id, title, report_type, description, financial_year } = v.values;
  const bank = db.prepare('SELECT id, financial_year FROM banks WHERE id = ?').get(bank_id);
  if (!bank) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ error: 'Selected bank does not exist.' });
  }

  const fy = (financial_year && String(financial_year).trim()) ? String(financial_year).trim() : (bank.financial_year || null);
  const info = db.prepare(
    `INSERT INTO reports (bank_id, title, report_type, description, financial_year, created_by) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(bank_id, title.trim(), report_type || null, description || null, fy, req.session.user.id);
  const reportId = Number(info.lastInsertRowid);
  logAction(req, 'create_report', 'report', reportId, `Added report "${title.trim()}"`);

  const files = req.files || [];
  const report = { id: reportId, title: title.trim() };
  const attachmentIds = files.length ? saveAttachments(req, report, files) : [];
  res.status(201).json({ id: reportId, attachment_ids: attachmentIds });
});

// Accepts either the legacy single `file` field or multiple `files` in
// one request (the report detail "Attachments" tab uses the latter).
router.post('/:id/attachments', requireAuth, upload.fields([
  { name: 'file', maxCount: MAX_FILES_PER_UPLOAD },
  { name: 'files', maxCount: MAX_FILES_PER_UPLOAD }
]), (req, res) => {
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
  const files = Object.values(req.files || {}).flat();
  if (!report) {
    removeUploadedFiles(files);
    return res.status(404).json({ error: 'Report not found.' });
  }
  if (!files.length) return res.status(400).json({ error: 'No file uploaded.' });
  if (files.length > MAX_FILES_PER_UPLOAD) {
    removeUploadedFiles(files);
    return res.status(400).json({ error: `Too many files at once (max ${MAX_FILES_PER_UPLOAD}).` });
  }

  const ids = saveAttachments(req, report, files);
  res.status(201).json({ id: ids[0], ids });
});

// In-app preview: same authentication and decryption as a download, but
// streamed inline with the uploaded file's own MIME type so the browser /
// client-side viewer shows it in its original format. Every *successful*
// preview load is logged on the attachment, so it shows up in the report's
// Activity tab and the master audit log just like a download does.
router.get('/attachments/:attachmentId/preview', requireAuth, (req, res) => {
  const attachment = db.prepare('SELECT * FROM attachments WHERE id = ?').get(req.params.attachmentId);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
  const filePath = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing from server.' });
  if (!previewInfo(attachment.original_name)) {
    return res.status(415).json({ error: 'Preview is not available for this file type. Download it to open it in its original format.' });
  }

  logAction(req, 'preview_attachment', 'attachment', attachment.id, `Viewed "${attachment.original_name}" in preview`);
  serveAttachmentPreview(req, res, attachment, filePath);
});

router.get('/attachments/:attachmentId/download', requireAuth, (req, res) => {
  const attachment = db.prepare('SELECT * FROM attachments WHERE id = ?').get(req.params.attachmentId);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
  const filePath = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing from server.' });

  logAction(req, 'download_attachment', 'attachment', attachment.id, `Downloaded "${attachment.original_name}"`);
  // Defence in depth if a browser ever disregarded the attachment
  // disposition: the payload must not execute as a document in our origin.
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

  // Encrypted-at-rest uploads are decrypted on the fly while streaming out;
  // legacy plaintext files (pre-encryption) download exactly as before.
  if (isEncryptedSync(filePath)) {
    let decryptStream;
    try {
      decryptStream = createDecryptStream(filePath);
    } catch (err) {
      console.error(`Could not decrypt attachment ${attachment.id}:`, err.message);
      return res.status(500).json({ error: 'This file could not be decrypted on the server.' });
    }
    res.attachment(attachment.original_name);
    if (attachment.filesize != null) res.setHeader('Content-Length', attachment.filesize);
    pipeline(decryptStream, res, (err) => {
      // A tampered file / wrong key fails the GCM check at end-of-stream -
      // headers may already be sent, so just log and drop the connection.
      if (err && !res.writableEnded) {
        console.error(`Decryption failed for attachment ${attachment.id}:`, err.message);
        res.destroy();
      }
    });
    return;
  }

  res.download(filePath, attachment.original_name);
});

// Master deletes attachments directly; others must file a delete request
// (see routes/deleteRequests.js, entity_type = 'attachment').
router.delete('/attachments/:attachmentId', requireAuth, requireRole('master'), (req, res) => {
  const attachment = db.prepare('SELECT * FROM attachments WHERE id = ?').get(req.params.attachmentId);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });

  const filePath = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
  if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  db.prepare('DELETE FROM attachments WHERE id = ?').run(attachment.id);

  logAction(req, 'delete_attachment', 'attachment', attachment.id, `Deleted attachment "${attachment.original_name}"`);
  res.json({ ok: true });
});

module.exports = router;
