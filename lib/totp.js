// lib/totp.js
// TOTP (RFC 6238) two-factor support built on Node's built-in crypto only -
// no third-party dependencies, in the spirit of lib/zipWriter.js.
//
// Exposes:
//   generateSecret()                 -> base32 secret (20 random bytes)
//   otpauthUri({ label, secret })    -> otpauth:// URI for authenticator apps
//   verifyTotp(secretBase32, code)   -> true if `code` matches now (±1 step)
//   encryptSecret / decryptSecret    -> AES-256-GCM at-rest protection
//   generateRecoveryCodes()          -> array of 8 human-friendly codes
//
// Also exports the primitives (base32Encode/Decode, hotp, totpCode) so the
// RFC 6238 test vectors can be verified in isolation.

const crypto = require('crypto');

/* ---------------- base32 (RFC 4648) ---------------- */

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/* ---------------- HOTP / TOTP core (RFC 4226 / 6238) ---------------- */

function hotp(secretBuf, counter, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

const TOTP_STEP = 30; // seconds

function currentCounter() {
  return Math.floor(Date.now() / 1000 / TOTP_STEP);
}

function totpCode(secretBase32, counter, digits = 6) {
  return hotp(base32Decode(secretBase32), counter, digits);
}

// Constant-time-ish string comparison for codes of equal length.
function codesEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// Accepts the current time step plus `window` steps on either side, so a
// slightly drifting phone clock still works (standard practice). Returns the
// matched time step, or null - callers that remember the last used step can
// then refuse to accept the same code twice (RFC 6238 §5.2).
function matchTotpStep(secretBase32, code, window = 1, digits = 6) {
  const normalized = String(code || '').replace(/[\s-]/g, '');
  if (!/^\d{6,8}$/.test(normalized)) return null;
  if (normalized.length !== digits) return null;
  const counter = currentCounter();
  for (let i = -window; i <= window; i++) {
    try {
      if (codesEqual(normalized, totpCode(secretBase32, counter + i, digits))) return counter + i;
    } catch (e) { /* bad secret */ }
  }
  return null;
}

function verifyTotp(secretBase32, code, window = 1, digits = 6) {
  return matchTotpStep(secretBase32, code, window, digits) !== null;
}

/* ---------------- authenticator app enrollment ---------------- */

function generateSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function otpauthUri({ label, secret, issuer = 'Audit Tracker' }) {
  const query = new URLSearchParams({ secret, issuer });
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?${query.toString()}`;
}

const secrets = require('./secrets');

/* ---------------- at-rest encryption for the shared secret ----------------
   The TOTP secret is as sensitive as a password, so it is stored
   AES-256-GCM encrypted. The key comes from TOTP_ENC_KEY, SESSION_SECRET,
   or the random persistent key in data/secrets.json (no .env required).
   Secrets encrypted with the old hardcoded development key can still be
   decrypted, but new encryptions always use the current key. */

const LEGACY_MATERIAL = 'audit-tracker-dev-secret-change-me';

function encryptionKey(material) {
  return crypto.createHash('sha256').update(material).digest();
}

function currentMaterial() {
  return process.env.TOTP_ENC_KEY || process.env.SESSION_SECRET || secrets.totp;
}

function encryptSecret(plainBase32) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(currentMaterial()), iv);
  const enc = Buffer.concat([cipher.update(String(plainBase32), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

// Decrypts and reports whether the blob was protected by the legacy
// hardcoded development key (public in old source), so callers can
// transparently re-encrypt it under the current key on next successful use
// (see decryptTotpForUser in routes/auth.js) instead of keeping that
// fallback load-bearing forever.
function decryptSecretInfo(stored) {
  const [ivB64, tagB64, dataB64] = String(stored).split('.');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Malformed TOTP secret blob.');
  const iv = Buffer.from(ivB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const materials = [{ material: currentMaterial(), legacy: false }];
  if (LEGACY_MATERIAL !== materials[0].material) materials.push({ material: LEGACY_MATERIAL, legacy: true });
  for (const { material, legacy } of materials) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(material), iv);
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      const secret = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      return { secret, legacy };
    } catch (e) { /* try the next key (GCM auth fails on a wrong key) */ }
  }
  throw new Error('Could not decrypt the stored TOTP secret.');
}

function decryptSecret(stored) {
  return decryptSecretInfo(stored).secret;
}

/* ---------------- recovery codes ----------------
   Human-friendly one-time codes (no ambiguous characters), shown once at
   enrollment; only their bcrypt hashes are stored. */

const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I,L,O,0,1

function generateRecoveryCodes(count = 8) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.randomBytes(8);
    const part = (n) => Array.from(bytes.slice(n, n + 4))
      .map(b => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]).join('');
    codes.push(`${part(0)}-${part(4)}`);
  }
  return codes;
}

// Normalises a code the user typed (login accepts TOTP or recovery codes).
function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[\s-]/g, '');
}

module.exports = {
  B32_ALPHABET,
  base32Encode,
  base32Decode,
  hotp,
  totpCode,
  matchTotpStep,
  verifyTotp,
  codesEqual,
  generateSecret,
  otpauthUri,
  encryptSecret,
  decryptSecret,
  decryptSecretInfo,
  generateRecoveryCodes,
  normalizeCode
};
