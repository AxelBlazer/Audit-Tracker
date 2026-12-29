// lib/fileVault.js
// AES-256-GCM encryption for uploaded files at rest.
//
// On-disk format (streamed, so multi-GB uploads never sit in memory):
//   [ "ATV1" magic (4 bytes) | IV (12 bytes) | ciphertext... | GCM tag (16 bytes) ]
//
// The DB still stores the *plaintext* size and the original stored_name, so
// nothing about the UI, exports or existing rows changes - a file is simply
// transparently decrypted when it is downloaded/exported, and legacy
// plaintext files (uploaded before this feature) are still served as-is
// until scripts/encrypt-existing-uploads.js converts them.
//
// Key material: DATA_ENC_KEY from .env if set, otherwise the persistent
// random `vault` key in data/secrets.json (generated on first use, same
// pattern as the session/TOTP keys in lib/secrets.js). Losing that key
// means the encrypted uploads cannot be recovered - back it up separately
// from the uploads themselves (see README "HTTPS and encryption at rest").

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform, pipeline } = require('stream');

const MAGIC = Buffer.from('ATV1', 'ascii');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + IV_LEN;

let secretsCache = null;
function vaultMaterial() {
  if (process.env.DATA_ENC_KEY) return process.env.DATA_ENC_KEY;
  if (!secretsCache) secretsCache = require('./secrets');
  if (!secretsCache.vault) throw new Error('No vault key available (data/secrets.json has no "vault" entry).');
  return secretsCache.vault;
}

function getKey() {
  return crypto.createHash('sha256').update(String(vaultMaterial())).digest();
}

// Encryption is on unless explicitly opted out with ENCRYPT_UPLOADS=0.
function isEnabled() {
  return process.env.ENCRYPT_UPLOADS !== '0';
}

function isEncryptedSync(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(MAGIC.length);
    const read = fs.readSync(fd, buf, 0, MAGIC.length, 0);
    return read === MAGIC.length && buf.equals(MAGIC);
  } catch (e) {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
  }
}

// Real executables disguised by extension (renamed .pdf/.docx/...) are
// rejected by magic bytes at the start of the upload stream. Legitimate
// documents/archives/images in the allowlist never start with these:
//   MZ (Windows PE/DOS), ELF (Linux), Mach-O (macOS), #! (scripts).
const EXECUTABLE_MAGICS = [
  Buffer.from([0x4d, 0x5a]),
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]),
  Buffer.from([0xce, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.from('#!', 'ascii')
];

function blockedFileError() {
  const err = new Error('Executable files are not allowed.');
  err.code = 'ERR_BLOCKED_FILE_TYPE';
  return err;
}

function createExecutablePeek() {
  let held = [];
  let heldLen = 0;
  let checked = false;
  const startsWithExecutableMagic = (buf) =>
    EXECUTABLE_MAGICS.some(magic => buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic));
  return new Transform({
    transform(chunk, enc, cb) {
      if (checked) return cb(null, chunk);
      held.push(chunk);
      heldLen += chunk.length;
      if (heldLen < 4) return cb(); // wait until the longest magic is decidable
      const buf = Buffer.concat(held);
      held = [];
      if (startsWithExecutableMagic(buf)) return cb(blockedFileError());
      checked = true;
      cb(null, buf);
    },
    flush(cb) {
      if (checked || heldLen === 0) return cb();
      const buf = Buffer.concat(held);
      held = [];
      if (startsWithExecutableMagic(buf)) return cb(blockedFileError());
      cb(null, buf);
    }
  });
}

// Streams `source` through AES-256-GCM into destPath in vault format.
// Resolves with the plaintext byte count (what multer reports as file.size
// and what we store in the DB for display purposes). With
// opts.rejectExecutables, upload streams whose first bytes are an
// executable/script magic are rejected (used for user uploads only - the
// one-off migration of pre-existing files passes no such option).
function encryptStreamToFile(source, destPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
    let size = 0;
    const counter = new Transform({
      transform(chunk, enc, cb) { size += chunk.length; cb(null, chunk); }
    });
    const ws = fs.createWriteStream(destPath);
    ws.write(Buffer.concat([MAGIC, iv]));
    const stages = [source];
    if (opts.rejectExecutables) stages.push(createExecutablePeek());
    stages.push(counter, cipher, ws);
    pipeline(...stages, (err) => {
      if (err) return reject(err);
      // GCM tag is only known once the cipher is finalised - it goes last.
      fs.appendFile(destPath, cipher.getAuthTag(), (appendErr) => {
        if (appendErr) return reject(appendErr);
        resolve({ size });
      });
    });
  });
}

function plainStreamToFile(source, destPath, opts = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const counter = new Transform({
      transform(chunk, enc, cb) { size += chunk.length; cb(null, chunk); }
    });
    const stages = [source];
    if (opts.rejectExecutables) stages.push(createExecutablePeek());
    stages.push(counter, fs.createWriteStream(destPath));
    pipeline(...stages, (err) => {
      if (err) return reject(err);
      resolve({ size });
    });
  });
}

// Sanitises a client-supplied original filename for storage/logging/download
// headers: basename only, no control characters, length-capped.
function sanitizeOriginalName(name) {
  const base = String(name || 'unnamed').split(/[\\/]/).pop() || 'unnamed';
  return base.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255) || 'unnamed';
}

// Resolves a DB stored_name inside uploadDir, rejecting anything that isn't
// a plain flat filename (defence in depth against a poisoned DB row turning
// a download/delete into a path outside uploads/).
function safeStoredPath(uploadDir, storedName) {
  const name = String(storedName || '');
  if (!name || path.basename(name) !== name) return null;
  const full = path.join(uploadDir, name);
  return path.resolve(full).startsWith(path.resolve(uploadDir) + path.sep) ? full : null;
}

// Encrypts a plaintext file in place (temp file + atomic replace), used by
// the one-off migration script for files uploaded before this feature.
async function encryptFileInPlace(filePath) {
  const tmp = `${filePath}.enc-tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const { size } = await encryptStreamToFile(fs.createReadStream(filePath), tmp);
    fs.renameSync(tmp, filePath);
    return size;
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (e) { /* nothing to clean up */ }
    throw err;
  }
}

// Returns a readable stream of decrypted plaintext. Throws synchronously if
// the file is truncated / not in vault format; a tampered file (or wrong
// key) surfaces as a stream 'error' once the GCM tag is checked at the end.
function createDecryptStream(filePath) {
  const { size } = fs.statSync(filePath);
  if (size < HEADER_LEN + TAG_LEN) throw new Error('Encrypted file is truncated or corrupt.');
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(HEADER_LEN);
    fs.readSync(fd, header, 0, HEADER_LEN, 0);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not an encrypted vault file.');
    const footer = Buffer.alloc(TAG_LEN);
    fs.readSync(fd, footer, 0, TAG_LEN, size - TAG_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), header.subarray(MAGIC.length));
    decipher.setAuthTag(footer);
    return fs.createReadStream(filePath, { start: HEADER_LEN, end: size - TAG_LEN - 1 }).pipe(decipher);
  } finally {
    fs.closeSync(fd);
  }
}

// Whole-file synchronous decrypt - for the ZIP export, which already loads
// attachment bytes into memory. Throws if the file is tampered with.
function decryptFileSync(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < HEADER_LEN + TAG_LEN || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Not an encrypted vault file.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), buf.subarray(MAGIC.length, HEADER_LEN));
  decipher.setAuthTag(buf.subarray(buf.length - TAG_LEN));
  return Buffer.concat([
    decipher.update(buf.subarray(HEADER_LEN, buf.length - TAG_LEN)),
    decipher.final()
  ]);
}

// Transparent read: decrypted bytes for vault files, raw bytes otherwise.
function readStoredFileSync(filePath) {
  return isEncryptedSync(filePath) ? decryptFileSync(filePath) : fs.readFileSync(filePath);
}

// Multer storage engine with the same {destination, filename} options shape
// as multer.diskStorage, except uploads are encrypted as they are written
// (plaintext never touches disk) when encryption is enabled. Falls back to
// plain disk writes when ENCRYPT_UPLOADS=0.
function createUploadStorage(opts) {
  const getDestination = opts.destination;
  const getFilename = opts.filename;
  return {
    _handleFile(req, file, cb) {
      getDestination(req, file, (destErr, destination) => {
        if (destErr) return cb(destErr);
        getFilename(req, file, (nameErr, filename) => {
          if (nameErr) return cb(nameErr);
          const finalPath = path.join(destination, filename);
          const store = isEnabled() ? encryptStreamToFile : plainStreamToFile;
          store(file.stream, finalPath, { rejectExecutables: true })
            .then(({ size }) => cb(null, { destination, filename, path: finalPath, size }))
            .catch((err) => {
              try { fs.unlinkSync(finalPath); } catch (e) { /* partial file may not exist */ }
              cb(err);
            });
        });
      });
    },
    _removeFile(req, file, cb) {
      fs.unlink(file.path, () => cb(null));
    }
  };
}

module.exports = {
  MAGIC,
  isEnabled,
  isEncryptedSync,
  encryptStreamToFile,
  encryptFileInPlace,
  createDecryptStream,
  decryptFileSync,
  readStoredFileSync,
  createUploadStorage,
  sanitizeOriginalName,
  safeStoredPath
};
