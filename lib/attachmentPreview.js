// lib/attachmentPreview.js
// Streams a stored attachment inline for the in-app viewer, in the MIME type
// of its original uploaded format. Vault files are decrypted on the fly,
// exactly like downloads (lib/fileVault.js); legacy plaintext files stream
// as-is. Office documents are first converted to PDF when a converter is
// available (lib/officeConvert.js), so Word/Excel/PowerPoint files are shown
// exactly in their original layout. Only formats listed in
// lib/previewTypes.js are served here - the caller's route logs who previewed
// what.

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const { isEncryptedSync, createDecryptStream } = require('./fileVault');
const { previewInfo } = require('./previewTypes');
const { officeExtension, renderOfficePreview } = require('./officeConvert');

// Content-Disposition: inline with an ASCII fallback plus RFC 5987 UTF-8
// filename so non-English upload names survive without breaking the header.
function inlineDisposition(name) {
  const original = String(name || 'file');
  const fallback = original.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').slice(0, 180) || 'file';
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(original)}`;
}

function sendPreviewHeaders(res, mime, name, length) {
  res.status(200);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', inlineDisposition(name));
  if (length != null) res.setHeader('Content-Length', length);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The frontend always fetches the bytes and embeds them from a blob: URL,
  // never this endpoint directly as a document - the sandbox CSP is defence
  // in depth so an SVG/text/office preview can't run script in our origin
  // even if its URL is opened directly in a tab.
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'private, no-store');
}

// Runs the preview; every failure is handled here (the routes fire and
// forget) and the returned promise never rejects.
async function serveAttachmentPreview(req, res, attachment, filePath) {
  try {
    const info = previewInfo(attachment.original_name);
    if (!info) {
      res.status(415).json({ error: 'Preview is not available for this file type. Download it to open it in its original format.' });
      return;
    }

    // Office files: show the exact original layout via PDF conversion.
    // DOCX/XLSX fall back to their bundled in-browser viewers when no
    // converter is installed or conversion fails; legacy formats have no
    // viewer, so they report the failure instead.
    const ext = officeExtension(attachment.original_name);
    if (ext) {
      let pdf = null;
      try {
        pdf = await renderOfficePreview(attachment, filePath, ext);
      } catch (err) {
        console.error(`Office preview conversion failed for attachment ${attachment.id}:`, err.message);
      }
      if (pdf) {
        const pdfName = path.parse(attachment.original_name).name + '.pdf';
        sendPreviewHeaders(res, 'application/pdf', pdfName, pdf.length);
        res.end(pdf);
        return;
      }
      if (info.kind === 'office') {
        res.status(415).json({ error: 'This file could not be converted for preview. Download it to open it in its original format.' });
        return;
      }
    }

    const encrypted = isEncryptedSync(filePath);
    let source;
    let plainSize = attachment.filesize;

    if (encrypted) {
      try {
        source = createDecryptStream(filePath);
      } catch (err) {
        console.error(`Could not decrypt attachment ${attachment.id} for preview:`, err.message);
        res.status(500).json({ error: 'This file could not be decrypted on the server.' });
        return;
      }
      if (plainSize == null) {
        const st = fs.statSync(filePath);
        plainSize = Math.max(0, st.size - 4 - 12 - 16); // ATV1 header + GCM tag
      }
    } else {
      source = fs.createReadStream(filePath);
      if (plainSize == null) plainSize = fs.statSync(filePath).size;
    }

    sendPreviewHeaders(res, info.mime, attachment.original_name, plainSize);

    pipeline(source, res, (err) => {
      // A tampered vault file / wrong key fails the GCM check at end-of-stream;
      // headers are already sent, so just log and drop the connection.
      if (err && !res.writableEnded && !res.destroyed) {
        console.error(`Preview stream failed for attachment ${attachment.id}:`, err.message);
        res.destroy();
      }
    });
  } catch (err) {
    console.error(`Preview failed for attachment ${attachment && attachment.id}:`, err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Preview failed on the server.' });
    else if (!res.writableEnded) res.destroy();
  }
}

module.exports = { serveAttachmentPreview, inlineDisposition };
