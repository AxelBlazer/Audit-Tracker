// db/database.js
// Single shared SQLite connection, using Node's own built-in `node:sqlite`
// module (DatabaseSync) instead of a third-party native addon. This avoids
// the "Could not locate the bindings file" problem entirely - there is
// nothing to compile or download, it ships with Node itself (v22.5+).
// The API (prepare().run/get/all) matches better-sqlite3 closely, so the
// rest of the app's code is unchanged.

const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, '..', 'data', 'audit_tracker.db');

// Make sure the data folder exists before opening the file.
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new DatabaseSync(DB_PATH);

// Pragmas that don't return a result row can go through exec().
db.exec('PRAGMA foreign_keys = ON');
// journal_mode returns a row, so it needs prepare().get() rather than exec().
try { db.prepare('PRAGMA journal_mode = WAL').get(); } catch (e) { /* fine on read-only filesystems */ }

module.exports = db;
