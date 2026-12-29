// lib/tls.js
// Loads the self-signed (or any) TLS certificate/key for HTTPS - this is
// what protects data *in transit*. Cert/key paths come from TLS_CERT_FILE /
// TLS_KEY_FILE in .env, defaulting to certs/server.crt + certs/server.key
// under the project root. Generate them with: npm run cert
//
// TLS is strictly opt-in: only active when TLS_ENABLED=1, so existing
// plain-HTTP installs keep working until an operator enables it.

const fs = require('fs');
const path = require('path');
const tls = require('tls');

const ROOT = path.join(__dirname, '..');

function resolvePath(p) {
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
}

function certPaths() {
  return {
    certFile: resolvePath(process.env.TLS_CERT_FILE || path.join('certs', 'server.crt')),
    keyFile: resolvePath(process.env.TLS_KEY_FILE || path.join('certs', 'server.key'))
  };
}

// Returns https server options, or null when TLS is not enabled. Throws a
// plain-language error (caught in server.js) when TLS_ENABLED=1 but the
// cert/key are missing or unreadable - failing loudly beats silently
// falling back to cleartext HTTP.
function loadTlsOptions() {
  if (process.env.TLS_ENABLED !== '1') return null;
  const { certFile, keyFile } = certPaths();
  if (!fs.existsSync(certFile)) {
    throw new Error(`TLS_ENABLED=1 but no certificate found at ${certFile}. Run: npm run cert`);
  }
  if (!fs.existsSync(keyFile)) {
    throw new Error(`TLS_ENABLED=1 but no private key found at ${keyFile}. Run: npm run cert`);
  }
  const key = fs.readFileSync(keyFile);
  const cert = fs.readFileSync(certFile);
  try {
    tls.createSecureContext({ key, cert });
  } catch (e) {
    throw new Error(`Could not load TLS certificate/key (${certFile} / ${keyFile}): ${e.message}. Regenerate with: npm run cert -- --force`);
  }
  return { key, cert, minVersion: 'TLSv1.2', honorCipherOrder: true };
}

module.exports = { loadTlsOptions, certPaths };
