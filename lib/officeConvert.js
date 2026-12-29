// lib/officeConvert.js
// Converts Microsoft Office documents to PDF with a locally installed
// converter, so the preview can show them exactly as they look in Word /
// Excel / PowerPoint instead of an approximation.
//
//   - Windows with Microsoft Office installed: COM automation (officeConvert.ps1)
//   - Otherwise: LibreOffice (`soffice --headless --convert-to pdf`)
//
// Set OFFICE_CONVERTER=off to disable, or =office / =soffice to force one.
// Converted PDFs are cached in memory only - they contain the decrypted
// document, so nothing is persisted to disk beyond the short-lived temp files
// the converter itself needs (removed as soon as conversion finishes).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { pipeline } = require('stream');
const { isEncryptedSync, createDecryptStream } = require('./fileVault');

const OFFICE_EXTS = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx']);
// Spreadsheets are shown by the in-app grid viewer instead: LibreOffice's
// print layout of a large workbook can take minutes (only one conversion runs
// at a time), while the grid renders it instantly with its real styles.
const SPREADSHEET_EXTS = new Set(['.xls', '.xlsx']);
const CONVERT_TIMEOUT_MS = 90 * 1000;

// In-memory LRU cache of converted PDFs (keyed by attachment identity).
const PDF_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const PDF_CACHE_MAX_ENTRY = 32 * 1024 * 1024;
const pdfCache = new Map();
let pdfCacheBytes = 0;

// Office apps are heavy and not built for parallel automation: run one
// conversion at a time and let requests queue behind each other.
let conversionQueue = Promise.resolve();

function officeExtension(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return OFFICE_EXTS.has(ext) ? ext : null;
}

function findSoffice() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe']
    : process.platform === 'darwin'
      ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice']
      : ['/usr/bin/soffice', '/usr/local/bin/soffice', '/opt/libreoffice/program/soffice', '/snap/bin/libreoffice'];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch (e) { /* keep looking */ }
  }
  const exe = process.platform === 'win32' ? 'soffice.exe' : 'soffice';
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, exe);
    try { if (fs.existsSync(candidate)) return candidate; } catch (e) { /* keep looking */ }
  }
  return null;
}

let microsoftOfficeInstalled = null;
function hasMicrosoftOffice() {
  if (microsoftOfficeInstalled !== null) return microsoftOfficeInstalled;
  microsoftOfficeInstalled = false;
  if (process.platform === 'win32') {
    try {
      execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Classes\\Word.Application'], {
        stdio: 'ignore', timeout: 5000, windowsHide: true
      });
      microsoftOfficeInstalled = true;
    } catch (e) {
      microsoftOfficeInstalled = false;
    }
  }
  return microsoftOfficeInstalled;
}

let converterCache;
function getOfficeConverter() {
  if (converterCache !== undefined) return converterCache;
  const pref = String(process.env.OFFICE_CONVERTER || 'auto').trim().toLowerCase();
  if (['off', 'none', '0', 'false', 'disabled'].includes(pref)) {
    converterCache = null;
    return converterCache;
  }
  const soffice = findSoffice();
  if (['soffice', 'libreoffice'].includes(pref)) {
    converterCache = soffice ? { type: 'soffice', bin: soffice } : null;
    return converterCache;
  }
  if (['office', 'msoffice', 'microsoft'].includes(pref)) {
    converterCache = process.platform === 'win32' ? { type: 'office' } : null;
    return converterCache;
  }
  // auto: prefer the installed Microsoft Office on Windows, else LibreOffice.
  if (process.platform === 'win32' && hasMicrosoftOffice()) {
    converterCache = { type: 'office' };
    return converterCache;
  }
  converterCache = soffice ? { type: 'soffice', bin: soffice } : null;
  return converterCache;
}

// True when this file is an Office document the server can convert.
function officePreviewAvailable(fileName) {
  return !!officeExtension(fileName) && !!getOfficeConverter();
}

function cacheKey(attachment) {
  return `${attachment.id}:${attachment.stored_name}:${attachment.filesize || 0}`;
}

function cacheGet(key) {
  if (!pdfCache.has(key)) return null;
  const pdf = pdfCache.get(key);
  pdfCache.delete(key); // refresh LRU position
  pdfCache.set(key, pdf);
  return pdf;
}

function cacheSet(key, pdf) {
  if (pdf.length > PDF_CACHE_MAX_ENTRY) return;
  if (pdfCache.has(key)) {
    pdfCacheBytes -= pdfCache.get(key).length;
    pdfCache.delete(key);
  }
  pdfCache.set(key, pdf);
  pdfCacheBytes += pdf.length;
  while (pdfCacheBytes > PDF_CACHE_MAX_BYTES) {
    const [oldKey, oldPdf] = pdfCache.entries().next().value;
    pdfCache.delete(oldKey);
    pdfCacheBytes -= oldPdf.length;
  }
}

function enqueueConversion(fn) {
  const result = conversionQueue.then(fn, fn);
  conversionQueue = result.catch(() => { /* keep the queue alive after failures */ });
  return result;
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    } catch (e) { /* already gone */ }
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch (e) { /* already gone */ }
  }
}

// Safety net after a timeout: the killed PowerShell may leave a headless
// WINWORD/EXCEL/POWERPNT COM server behind. Only processes started after the
// conversion began and without a window (i.e. ours, not a user's Office) are
// stopped.
function killStrayOffice(startedAt) {
  if (process.platform !== 'win32') return;
  const ticks = (BigInt(startedAt.getTime()) + 62135596800000n) * 10000n; // .NET ticks
  const script = 'Get-Process WINWORD,EXCEL,POWERPNT -ErrorAction SilentlyContinue | ' +
    `Where-Object { $_.MainWindowHandle -eq 0 -and $_.StartTime.ToUniversalTime().Ticks -gt [long]${ticks} } | ` +
    'Stop-Process -Force -ErrorAction SilentlyContinue';
  try {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, detached: true, stdio: 'ignore'
    }).unref();
  } catch (e) { /* best effort */ }
}

function runProcess(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      const err = new Error(`Conversion timed out after ${Math.round(timeoutMs / 1000)}s.`);
      err.timedOut = true;
      killTree(child.pid);
      finish(err);
    }, timeoutMs);
    function finish(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve();
    }
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', (err) => finish(err));
    child.on('exit', (code) => {
      if (code === 0) finish();
      else finish(new Error(`Converter exited with code ${code}${stderr.trim() ? ': ' + stderr.trim() : ''}`));
    });
  });
}

function decryptFileTo(filePath, destPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath, { mode: 0o600 });
    pipeline(createDecryptStream(filePath), out, (err) => (err ? reject(err) : resolve()));
  });
}

function powershellPath() {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try { if (fs.existsSync(full)) return full; } catch (e) { /* fall back to PATH */ }
  return 'powershell.exe';
}

// Returns the converted PDF as a Buffer, or null when no converter is
// available for this file. Throws when a configured converter fails (the
// caller falls back to the in-browser viewers).
async function renderOfficePreview(attachment, filePath, ext) {
  const converter = getOfficeConverter();
  // Spreadsheets fall through to the in-app grid viewer (fast, styled).
  if (!converter || !OFFICE_EXTS.has(ext) || SPREADSHEET_EXTS.has(ext)) return null;

  const key = cacheKey(attachment);
  const cached = cacheGet(key);
  if (cached) return cached;

  return enqueueConversion(async () => {
    const cachedAgain = cacheGet(key);
    if (cachedAgain) return cachedAgain;

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-office-preview-'));
    const startedAt = new Date();
    try {
      // The converters want a real file, so encrypted uploads are decrypted
      // into the temp dir (deleted in the finally block).
      const inputPath = path.join(tempDir, 'input' + ext);
      if (isEncryptedSync(filePath)) await decryptFileTo(filePath, inputPath);
      else fs.copyFileSync(filePath, inputPath);

      const outputPath = path.join(tempDir, 'output.pdf');
      if (converter.type === 'office') {
        await runProcess(powershellPath(), [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', path.join(__dirname, 'officeConvert.ps1'),
          '-InputPath', inputPath, '-OutputPath', outputPath, '-Extension', ext
        ], CONVERT_TIMEOUT_MS);
      } else {
        // A fresh profile per conversion: LibreOffice refuses to start a
        // second headless instance while another one holds the default
        // profile, which otherwise makes the next conversion hang.
        const profile = path.join(tempDir, 'lo-profile').replace(/\\/g, '/');
        await runProcess(converter.bin, [
          '--headless', '--norestore',
          `-env:UserInstallation=file:///${profile}`,
          '--convert-to', 'pdf', '--outdir', tempDir, inputPath
        ], CONVERT_TIMEOUT_MS);
        const produced = path.join(tempDir, path.parse(inputPath).name + '.pdf');
        if (fs.existsSync(produced)) fs.renameSync(produced, outputPath);
      }

      const pdf = fs.readFileSync(outputPath);
      if (!pdf.length) throw new Error('Conversion produced an empty PDF.');
      cacheSet(key, pdf);
      return pdf;
    } catch (err) {
      if (err && err.timedOut) killStrayOffice(startedAt);
      throw err;
    } finally {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
  });
}

module.exports = {
  OFFICE_EXTS,
  officeExtension,
  officePreviewAvailable,
  getOfficeConverter,
  renderOfficePreview
};
