const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = path.join(__dirname, '..', 'data', 'secrets.json');

function loadOrCreate() {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (saved && typeof saved.session === 'string' && typeof saved.totp === 'string') {
      // Backfill the vault key (added with uploads-at-rest encryption) onto
      // installs whose secrets.json predates it, preserving existing keys.
      if (typeof saved.vault !== 'string' || !saved.vault) {
        saved.vault = crypto.randomBytes(32).toString('hex');
        try { fs.writeFileSync(FILE, JSON.stringify(saved), { mode: 0o600 }); } catch (e) { /* read-only filesystem */ }
      }
      return saved;
    }
  } catch (e) { /* first run, or unreadable file - generate below */ }

  const secrets = {
    session: crypto.randomBytes(48).toString('hex'),
    totp: crypto.randomBytes(32).toString('hex'),
    vault: crypto.randomBytes(32).toString('hex')
  };
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(secrets), { mode: 0o600 });
  } catch (e) { /* read-only filesystem: env overrides still work */ }
  return secrets;
}

module.exports = loadOrCreate();
