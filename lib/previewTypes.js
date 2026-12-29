// lib/previewTypes.js
// Maps an uploaded file's extension to the in-app preview strategy.
//
// "kind" tells the frontend which viewer to use so the file is shown in the
// same format it was uploaded in (PDF as PDF, images as images, DOCX as a
// Word-style document, XLSX as a spreadsheet grid, text/CSV as text). "mime"
// is the Content-Type the inline preview endpoint serves. Anything not in
// this table has no safe, faithful in-app preview and is shown as a clear
// "download to open it in its original format" message instead.
//
// Keep this table in sync with PREVIEW_EXT_KINDS on the client
// (public/js/app.js) - the client only uses its copy as a fallback when an
// API payload doesn't include preview_kind.

const path = require('path');
const { officePreviewAvailable } = require('./officeConvert');

const PREVIEW_TYPES = {
  '.pdf': { kind: 'pdf', mime: 'application/pdf', label: 'PDF document' },

  '.jpg': { kind: 'image', mime: 'image/jpeg', label: 'JPG image' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg', label: 'JPEG image' },
  '.png': { kind: 'image', mime: 'image/png', label: 'PNG image' },
  '.gif': { kind: 'image', mime: 'image/gif', label: 'GIF image' },
  '.webp': { kind: 'image', mime: 'image/webp', label: 'WEBP image' },
  '.bmp': { kind: 'image', mime: 'image/bmp', label: 'BMP image' },
  '.svg': { kind: 'image', mime: 'image/svg+xml', label: 'SVG image' },

  '.txt': { kind: 'text', mime: 'text/plain; charset=utf-8', label: 'Text file' },
  '.csv': { kind: 'text', mime: 'text/plain; charset=utf-8', label: 'CSV file (text)' },

  '.docx': {
    kind: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    label: 'Word document (DOCX)'
  },
  '.xlsx': {
    kind: 'xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    label: 'Excel workbook (XLSX)'
  },

  // Legacy / other Office formats have no in-browser viewer of their own.
  // XLS is still readable by the bundled SheetJS grid; DOC/PPT are converted
  // to PDF by the server when a converter is installed (lib/officeConvert.js),
  // otherwise previewInfo() reports them as not previewable.
  '.doc': { kind: 'office', mime: 'application/msword', label: 'Word document (DOC)' },
  '.xls': { kind: 'xlsx', mime: 'application/vnd.ms-excel', label: 'Excel workbook (XLS)' },
  '.ppt': { kind: 'office', mime: 'application/vnd.ms-powerpoint', label: 'PowerPoint presentation (PPT)' },
  '.pptx': {
    kind: 'office',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    label: 'PowerPoint presentation (PPTX)'
  }
};

// Returns { kind, mime, label } for a previewable upload, or null.
function previewInfo(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  const info = PREVIEW_TYPES[ext] || null;
  if (info && info.kind === 'office' && !officePreviewAvailable(fileName)) return null;
  return info;
}

// Adds preview_kind / preview_label to an attachment row for API responses.
function withPreviewInfo(attachment) {
  const info = previewInfo(attachment && attachment.original_name);
  return {
    ...attachment,
    preview_kind: info ? info.kind : null,
    preview_label: info ? info.label : null
  };
}

module.exports = { PREVIEW_TYPES, previewInfo, withPreviewInfo };
