const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const db = require('../db/database');
const { requireAuth, requireRole, logAction } = require('../middleware/auth');
const { validate, LIMITS } = require('../lib/validate');
const { createUploadStorage, isEncryptedSync, createDecryptStream, sanitizeOriginalName, safeStoredPath } = require('../lib/fileVault');
const { previewInfo, withPreviewInfo } = require('../lib/previewTypes');
const { serveAttachmentPreview } = require('../lib/attachmentPreview');
const { pipeline } = require('stream');

const MAX_PO_FILES = 10;
const SAFE_EXTENSIONS = /\.(pdf|docx?|xlsx?|pptx?|txt|csv|rtf|odt|ods|odp|jpe?g|png|gif|webp|bmp|svg|zip|7z|rar|eml|msg)$/i;

const PO_FIELDS = {
  bank_id: { type: 'int', required: true, min: 1 },
  po_number: { type: 'string', max: 80 },
  audit_type: { type: 'string', max: LIMITS.reportType },
  date_sent: { type: 'string', max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ },
  date_received: { type: 'string', max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ },
  notes: { type: 'string', max: LIMITS.notes },
  // Charset-restricted like reports/banks FYs (see routes/reports.js).
  financial_year: { type: 'string', max: LIMITS.financialYear, pattern: /^[A-Za-z0-9][A-Za-z0-9 .()\-_/]{0,19}$/ },
  status: { type: 'enum', values: ['sent', 'received', 'pending', 'in_progress'], default: 'sent' }
};
const PO_UPDATE_FIELDS = { ...PO_FIELDS, bank_id: { type: 'int', min: 1 } };

const router = express.Router();

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Encrypted at rest as uploads stream in (see lib/fileVault.js), same as
// report attachments. ENCRYPT_UPLOADS=0 in .env opts out.
const storage = createUploadStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const unique = crypto.randomBytes(8).toString('hex');
    const ext = path.extname(file.originalname);
    const safeExt = SAFE_EXTENSIONS.test(ext) ? ext.slice(0, 10) : '';
    cb(null, `po-${Date.now()}-${unique}${safeExt}`);
  }
});
const upload = multer({
  storage,
  limits: {
    fileSize: (parseInt(process.env.MAX_UPLOAD_MB, 10) || 2048) * 1024 * 1024,
    files: MAX_PO_FILES,
    parts: MAX_PO_FILES + 10,
    fields: 20,
    fieldSize: 256 * 1024
  }
});

// Any authenticated user can add/edit a purchase order and upload its
// document - this is intentionally more open than banks (master-only) or
// reports (role-gated status flow), since POs are a lighter-weight,
// shared tracking record. Every PO must be tied to an existing bank.

router.get('/', requireAuth, (req, res) => {
  const { bank_id, status, fy, page, page_size } = req.query;
  let where = ' WHERE 1=1';
  const params = [];
  if (bank_id) { where += ' AND p.bank_id = ?'; params.push(bank_id); }
  if (status) { where += ' AND p.status = ?'; params.push(status); }
  if (fy) { where += ' AND p.financial_year = ?'; params.push(fy); }
  const baseSql = `SELECT p.*, b.name AS bank_name, b.code AS bank_code, u.username AS created_by_name
             FROM purchase_orders p
             JOIN banks b ON b.id = p.bank_id
             JOIN users u ON u.id = p.created_by${where}`;

  if (page || page_size) {
    const total = db.prepare(`SELECT COUNT(*) AS c FROM purchase_orders p${where}`).get(...params).c;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(page_size, 10) || 20));
    const offset = (pageNum - 1) * pageSize;
    const orders = db.prepare(`${baseSql} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
    return res.json({ orders, total, page: pageNum, page_size: pageSize });
  }

  const orders = db.prepare(`${baseSql} ORDER BY p.created_at DESC`).all(...params);
  res.json({ orders });
});

router.get('/:id', requireAuth, (req, res) => {
  const order = db.prepare(
    `SELECT p.*, b.name AS bank_name, b.code AS bank_code, u.username AS created_by_name
     FROM purchase_orders p JOIN banks b ON b.id = p.bank_id JOIN users u ON u.id = p.created_by
     WHERE p.id = ?`
  ).get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Purchase order not found.' });

  const attachments = db.prepare(
    `SELECT a.id, a.original_name, a.filesize, a.uploaded_at, u.username AS uploaded_by_name
     FROM po_attachments a JOIN users u ON u.id = a.uploaded_by WHERE a.po_id = ? ORDER BY a.uploaded_at DESC`
  ).all(order.id);

  res.json({ order, attachments: attachments.map(withPreviewInfo) });
});

router.post('/', requireAuth, (req, res) => {
  const v = validate(req.body, PO_FIELDS);
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { bank_id, po_number, audit_type, date_sent, date_received, notes, financial_year, status } = v.values;
  const bank = db.prepare('SELECT id, name, financial_year FROM banks WHERE id = ?').get(bank_id);
  if (!bank) return res.status(400).json({ error: 'Selected bank does not exist.' });
  // Explicitly asked in the form (defaults to the bank's year, but can be
  // overridden - e.g. a repeat PO issued in a later year for the same
  // long-standing bank record).
  const fy = financial_year || bank.financial_year || null;
  // Status can be set up front too (e.g. logging a PO that was already
  // received) rather than always starting at 'sent'; validate() allowlists it.
  const initialStatus = status || 'sent';
  const initialDateReceived = (initialStatus === 'received' && !date_received)
    ? new Date().toISOString().slice(0, 10)
    : (date_received || null);

  const info = db.prepare(
    `INSERT INTO purchase_orders (bank_id, po_number, audit_type, date_sent, date_received, notes, financial_year, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(bank_id, po_number || null, audit_type || null, date_sent || null, initialDateReceived, notes || null, fy, initialStatus, req.session.user.id);

  const newId = Number(info.lastInsertRowid);
  logAction(req, 'create_po', 'purchase_order', newId, `Added purchase order${po_number ? ` "${po_number}"` : ''} for ${bank.name} (FY ${fy || 'unset'})`);
  res.status(201).json({ id: newId });
});

router.put('/:id', requireAuth, (req, res) => {
  const order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Purchase order not found.' });

  const v = validate(req.body, PO_UPDATE_FIELDS);
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const f = v.values;
  const field = (key) => Object.prototype.hasOwnProperty.call(req.body, key) ? f[key] : order[key];
  db.prepare(
    `UPDATE purchase_orders SET po_number = ?, audit_type = ?, date_sent = ?, date_received = ?, notes = ?, financial_year = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(
    field('po_number') || null, field('audit_type') || null,
    field('date_sent') || null, field('date_received') || null,
    field('notes') || null, field('financial_year') || null, order.id
  );

  logAction(req, 'update_po', 'purchase_order', order.id, `Updated purchase order${order.po_number ? ` "${order.po_number}"` : ''}`);
  res.json({ ok: true });
});

router.put('/:id/status', requireAuth, (req, res) => {
  const v = validate(req.body, { status: { type: 'enum', required: true, values: ['sent', 'received', 'pending', 'in_progress'] } });
  if (!v.ok) return res.status(400).json({ error: v.errors[0] });
  const { status } = v.values;
  const order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Purchase order not found.' });

  // If marking as received and no receipt date was set yet, default it to
  // today so "when it came back" is captured without an extra step.
  const dateReceived = (status === 'received' && !order.date_received)
    ? new Date().toISOString().slice(0, 10)
    : order.date_received;

  db.prepare(`UPDATE purchase_orders SET status = ?, date_received = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(status, dateReceived, order.id);

  logAction(req, 'update_po_status', 'purchase_order', order.id, `Purchase order${order.po_number ? ` "${order.po_number}"` : ''} set to ${status}`);
  res.json({ ok: true });
});

// Master deletes directly; everyone else files a delete request (same
// two-step workflow as banks and reports).
router.delete('/:id', requireAuth, requireRole('master'), (req, res) => {
  const order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Purchase order not found.' });

  const attachments = db.prepare('SELECT * FROM po_attachments WHERE po_id = ?').all(order.id);
  attachments.forEach(a => {
    const p = safeStoredPath(UPLOAD_DIR, a.stored_name);
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  });
  db.prepare('DELETE FROM po_attachments WHERE po_id = ?').run(order.id);
  db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(order.id);

  logAction(req, 'delete_po', 'purchase_order', order.id, `Deleted purchase order${order.po_number ? ` "${order.po_number}"` : ''}`);
  res.json({ ok: true });
});

// --- Attachments (the PO document itself, scan of the signed PO, etc.) ---

router.post('/:id/attachments', requireAuth, upload.single('file'), (req, res) => {
  const order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) {
    // Multer already wrote the file before this handler ran - remove it so
    // a bogus PO id can't be used to fill the disk with orphans.
    if (req.file) { const p = safeStoredPath(UPLOAD_DIR, req.file.filename); if (p && fs.existsSync(p)) { try { fs.unlinkSync(p); } catch (e) { /* already gone */ } } }
    return res.status(404).json({ error: 'Purchase order not found.' });
  }
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

  const safeName = sanitizeOriginalName(req.file.originalname);
  const info = db.prepare(
    `INSERT INTO po_attachments (po_id, original_name, stored_name, filesize, uploaded_by) VALUES (?, ?, ?, ?, ?)`
  ).run(order.id, safeName, req.file.filename, req.file.size, req.session.user.id);

  logAction(req, 'upload_po_attachment', 'purchase_order', order.id, `Uploaded "${safeName}" to purchase order${order.po_number ? ` "${order.po_number}"` : ''}`);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

// In-app preview of a PO document (same inline/decrypt streaming as report
// attachments - see lib/attachmentPreview.js).
router.get('/attachments/:attachmentId/preview', requireAuth, (req, res) => {
  const attachment = db.prepare('SELECT * FROM po_attachments WHERE id = ?').get(req.params.attachmentId);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
  const filePath = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing from server.' });
  if (!previewInfo(attachment.original_name)) {
    return res.status(415).json({ error: 'Preview is not available for this file type. Download it to open it in its original format.' });
  }

  logAction(req, 'preview_po_attachment', 'purchase_order', attachment.po_id, `Viewed "${attachment.original_name}" in preview`);
  serveAttachmentPreview(req, res, attachment, filePath);
});

router.get('/attachments/:attachmentId/download', requireAuth, (req, res) => {
  const attachment = db.prepare('SELECT * FROM po_attachments WHERE id = ?').get(req.params.attachmentId);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
  const filePath = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing from server.' });

  logAction(req, 'download_po_attachment', 'purchase_order', attachment.po_id, `Downloaded "${attachment.original_name}"`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

  // Encrypted-at-rest uploads are decrypted on the fly while streaming out;
  // legacy plaintext files (pre-encryption) download exactly as before.
  if (isEncryptedSync(filePath)) {
    let decryptStream;
    try {
      decryptStream = createDecryptStream(filePath);
    } catch (err) {
      console.error(`Could not decrypt PO attachment ${attachment.id}:`, err.message);
      return res.status(500).json({ error: 'This file could not be decrypted on the server.' });
    }
    res.attachment(attachment.original_name);
    if (attachment.filesize != null) res.setHeader('Content-Length', attachment.filesize);
    pipeline(decryptStream, res, (err) => {
      if (err && !res.writableEnded) {
        console.error(`Decryption failed for PO attachment ${attachment.id}:`, err.message);
        res.destroy();
      }
    });
    return;
  }

  res.download(filePath, attachment.original_name);
});

// No user except master can delete a file directly - not even the person
// who uploaded it. Other users must file a delete request for the PO
// document (entity_type 'po_attachment' in routes/deleteRequests.js),
// which master approves or rejects.
router.delete('/attachments/:attachmentId', requireAuth, requireRole('master'), (req, res) => {
  const attachment = db.prepare('SELECT * FROM po_attachments WHERE id = ?').get(req.params.attachmentId);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });

  const filePath = safeStoredPath(UPLOAD_DIR, attachment.stored_name);
  if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  db.prepare('DELETE FROM po_attachments WHERE id = ?').run(attachment.id);

  logAction(req, 'delete_po_attachment', 'purchase_order', attachment.po_id, `Deleted attachment "${attachment.original_name}"`);
  res.json({ ok: true });
});

module.exports = router;
