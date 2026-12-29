// db/init.js
// Creates every table (if it doesn't already exist) and seeds the single
// master account on first run. Safe to run repeatedly - `CREATE TABLE IF
// NOT EXISTS` and an existence check on the master user make it idempotent.
// Run manually with `npm run seed`, or it is called automatically by
// server.js on startup.

require('dotenv').config();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('./database');

// SQLite requires foreign-key enforcement to be off for the duration of a
// rename/recreate/copy/drop table rebuild whenever other tables hold a
// foreign key into the table being rebuilt (as reports/purchase_orders do
// into banks) - otherwise the final DROP of the temp table fails with
// "FOREIGN KEY constraint failed" because SQLite won't drop a table that
// still has rows referencing it via another table's FK, even though the
// data was already copied across under the same ids.
//
// Separately (and this bit anyone reading old versions of this file
// should note): by default, `ALTER TABLE x RENAME TO y` also rewrites the
// stored FOREIGN KEY text of every OTHER table that references x, so it
// keeps pointing at y. That's usually helpful, but not for a rebuild like
// this one where the table ends up back under its original name anyway -
// it means every child table's FK gets silently rewritten to point at
// the *temporary* name partway through, and never rewritten back, since
// nothing renames "banks_pre_x" back to "banks" (a fresh table is
// CREATEd under the real name instead). `PRAGMA legacy_alter_table = ON`
// disables that auto-rewrite for the duration, so reports.bank_id etc.
// simply keep reading "REFERENCES banks(id)" the whole way through -
// which is correct, since that's the name the table has both before this
// runs and after. (A previous version of this function didn't set this,
// which is why repairDanglingBankForeignKeys() below exists - to fix the
// stale references that earlier bug already baked into people's
// databases.)
function withForeignKeysOff(fn) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('PRAGMA legacy_alter_table = ON');
  try {
    db.exec('BEGIN');
    fn();
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) { /* nothing to roll back */ }
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA legacy_alter_table = OFF');
    throw err;
  }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA legacy_alter_table = OFF');
}

// One-off repair: an earlier version of migrateBankStatusWorkflow below
// didn't use withForeignKeysOff, so on a database where reports/purchase
// orders already existed, it could rename "banks" to a
// banks_pre_status/banks_pre_pending holding table, create a fresh empty
// "banks", and then fail on the final DROP - leaving the real bank rows
// stranded in the old table while the app queries the new, empty one.
// This detects that stuck state and finishes the job safely before
// anything else runs. Safe to run every time: it's a no-op once there's
// nothing stale left over.
function recoverStuckBankRebuild() {
  ['banks_pre_status', 'banks_pre_pending'].forEach(staleName => {
    const stale = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(staleName);
    if (!stale) return;

    const banksExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='banks'").get();
    if (!banksExists) return; // shouldn't happen, but nothing sane to do here

    const currentCount = db.prepare('SELECT COUNT(*) AS n FROM banks').get().n;
    const staleCount = db.prepare(`SELECT COUNT(*) AS n FROM ${staleName}`).get().n;

    withForeignKeysOff(() => {
      if (currentCount === 0 && staleCount > 0) {
        // The real data is sitting in the stale table and "banks" is
        // empty - copy it across (matching columns only) before dropping.
        const newCols = db.prepare('PRAGMA table_info(banks)').all().map(c => c.name);
        const staleCols = db.prepare(`PRAGMA table_info(${staleName})`).all().map(c => c.name);
        const shared = newCols.filter(c => staleCols.includes(c));
        const rows = db.prepare(`SELECT ${shared.join(', ')} FROM ${staleName}`).all();
        const insert = db.prepare(`INSERT INTO banks (${shared.join(', ')}) VALUES (${shared.map(() => '?').join(', ')})`);
        rows.forEach(r => insert.run(...shared.map(c => r[c])));
      }
      // Either the data's now been copied across, or "banks" already had
      // rows (a previous run already recovered it) - the leftover table
      // itself is never needed again.
      db.exec(`DROP TABLE IF EXISTS ${staleName}`);
    });

    if (currentCount === 0 && staleCount > 0) {
      console.log(`Recovered ${staleCount} bank row(s) stranded in ${staleName} by an earlier interrupted migration.`);
    }
  });
}

// One-off repair: migrateBankStatusWorkflow (and, in an intermediate
// broken version of this file, migrateBankStatusPending too) used
// `ALTER TABLE banks RENAME TO banks_pre_status` as a step. SQLite
// auto-updates *other* tables' stored foreign-key text to follow a
// rename - so reports.bank_id and purchase_orders.bank_id ended up
// permanently reading "REFERENCES banks_pre_status(id)" in their saved
// schema, even after "banks" was recreated under its real name. That
// table no longer exists, so any INSERT/UPDATE with foreign_keys=ON then
// fails with "no such table: main.banks_pre_status" - reads are
// unaffected (which is why this could go unnoticed until someone tried
// to add a report or PO). This rebuilds the affected table with a
// corrected FOREIGN KEY, copying every row across unchanged. It has the
// same side effect on ITS OWN children (renaming "reports" mid-repair
// updates attachments.report_id's stored FK text the same way) - that's
// why callers below chain repairs table-by-table down each dependency,
// and why the temp name is passed in rather than hardcoded, so a repair
// never mistakes its own leftover temp table for a real stale reference.
// Safe to run repeatedly - only acts on a table whose stored schema still
// contains one of the given stale substrings.
function repairDanglingForeignKey(table, staleRefSubstrings, createTableSql) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table);
  if (!row || !row.sql) return;
  if (!staleRefSubstrings.some(s => row.sql.includes(s))) return;

  const tmpName = `${table}_fk_repair_tmp`;
  withForeignKeysOff(() => {
    db.exec(`ALTER TABLE ${table} RENAME TO ${tmpName};`);
    db.exec(createTableSql);
    const newCols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    const staleCols = db.prepare(`PRAGMA table_info(${tmpName})`).all().map(c => c.name);
    const shared = newCols.filter(c => staleCols.includes(c));
    db.exec(`INSERT INTO ${table} (${shared.join(', ')}) SELECT ${shared.join(', ')} FROM ${tmpName};`);
    db.exec(`DROP TABLE ${tmpName};`);
  });
  console.log(`Repaired ${table}: foreign key was pointing at a table that no longer exists (${staleRefSubstrings.join(', ')}).`);
}

function repairDanglingBankForeignKeys() {
  repairDanglingForeignKey('reports', ['banks_pre_status', 'banks_pre_pending'], `
    CREATE TABLE reports (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_id      INTEGER NOT NULL,
      title        TEXT NOT NULL,
      report_type  TEXT,
      description  TEXT,
      status       TEXT NOT NULL DEFAULT 'draft'
                   CHECK(status IN ('draft','submitted','checked','approved','rejected','closed')),
      remark       TEXT,
      financial_year TEXT,
      created_by   INTEGER NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (bank_id) REFERENCES banks(id),
      FOREIGN KEY (created_by) REFERENCES users(id)
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_reports_bank ON reports(bank_id);');

  // Renaming "reports" above (if it ran) just did the exact same thing to
  // attachments.report_id's stored FK text - repair that too.
  repairDanglingForeignKey('attachments', ['reports_fk_repair_tmp'], `
    CREATE TABLE attachments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id     INTEGER NOT NULL,
      original_name TEXT NOT NULL,
      stored_name   TEXT NOT NULL,
      filesize      INTEGER,
      uploaded_by   INTEGER NOT NULL,
      uploaded_at   TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (report_id) REFERENCES reports(id),
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_attachments_report ON attachments(report_id);');

  repairDanglingForeignKey('purchase_orders', ['banks_pre_status', 'banks_pre_pending'], `
    CREATE TABLE purchase_orders (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_id        INTEGER NOT NULL,
      po_number      TEXT,
      audit_type     TEXT,
      date_sent      TEXT,
      date_received  TEXT,
      status         TEXT NOT NULL DEFAULT 'sent' CHECK(status IN ('sent','received','in_progress','completed','cancelled')),
      notes          TEXT,
      financial_year TEXT,
      created_by     INTEGER NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (bank_id) REFERENCES banks(id),
      FOREIGN KEY (created_by) REFERENCES users(id)
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_po_bank ON purchase_orders(bank_id);');

  // Same cascade as attachments above, one level down from purchase_orders.
  repairDanglingForeignKey('po_attachments', ['purchase_orders_fk_repair_tmp'], `
    CREATE TABLE po_attachments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id         INTEGER NOT NULL,
      original_name TEXT NOT NULL,
      stored_name   TEXT NOT NULL,
      filesize      INTEGER,
      uploaded_by   INTEGER NOT NULL,
      uploaded_at   TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (po_id) REFERENCES purchase_orders(id),
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_po_attachments_po ON po_attachments(po_id);');
}

// One-off: purchase order status is now exactly 4 values - sent, received,
// pending, in_progress - instead of the original 5 (sent/received/
// in_progress/completed/cancelled). 'completed' rows become 'received'
// (the PO's audit work came back) and 'cancelled' rows become 'pending'
// (nothing resolved yet) so no existing row is left holding a status the
// app no longer recognises. Safe to run repeatedly - only acts while the
// table's stored CHECK still allows the old 'completed' value.
function migratePurchaseOrderStatusFields() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='purchase_orders'").get();
  if (!row || !row.sql || !row.sql.includes("'completed'")) return;

  withForeignKeysOff(() => {
    db.exec(`
      ALTER TABLE purchase_orders RENAME TO purchase_orders_status_tmp;

      CREATE TABLE purchase_orders (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        bank_id        INTEGER NOT NULL,
        po_number      TEXT,
        audit_type     TEXT,
        date_sent      TEXT,
        date_received  TEXT,
        status         TEXT NOT NULL DEFAULT 'sent' CHECK(status IN ('sent','received','pending','in_progress')),
        notes          TEXT,
        financial_year TEXT,
        created_by     INTEGER NOT NULL,
        created_at     TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (bank_id) REFERENCES banks(id),
        FOREIGN KEY (created_by) REFERENCES users(id)
      );

      INSERT INTO purchase_orders (id, bank_id, po_number, audit_type, date_sent, date_received, status, notes, financial_year, created_by, created_at, updated_at)
        SELECT id, bank_id, po_number, audit_type, date_sent, date_received,
          CASE status WHEN 'completed' THEN 'received' WHEN 'cancelled' THEN 'pending' ELSE status END,
          notes, financial_year, created_by, created_at, updated_at
        FROM purchase_orders_status_tmp;

      DROP TABLE purchase_orders_status_tmp;
    `);
  });
  db.exec('CREATE INDEX IF NOT EXISTS idx_po_bank ON purchase_orders(bank_id);');
  console.log("Migrated purchase_orders.status to 4 values (sent/received/pending/in_progress); 'completed' -> received, 'cancelled' -> pending.");
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name     TEXT NOT NULL,
      role          TEXT NOT NULL CHECK(role IN ('master','maker','checker','approver')),
      status        TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      created_by    INTEGER
    );

    CREATE TABLE IF NOT EXISTS banks (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT NOT NULL,
      code           TEXT,
      address        TEXT,
      contact_person TEXT,
      contact_email  TEXT,
      contact_phone  TEXT,
      notes          TEXT,
      status         TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','schedule','ongoing','done')),
      financial_year TEXT,
      audit_report_types TEXT,
      created_by     INTEGER NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS reports (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_id      INTEGER NOT NULL,
      title        TEXT NOT NULL,
      report_type  TEXT,
      description  TEXT,
      status       TEXT NOT NULL DEFAULT 'draft'
                   CHECK(status IN ('draft','submitted','checked','approved','rejected','closed')),
      remark       TEXT,
      financial_year TEXT,
      created_by   INTEGER NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (bank_id) REFERENCES banks(id),
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id     INTEGER NOT NULL,
      original_name TEXT NOT NULL,
      stored_name   TEXT NOT NULL,
      filesize      INTEGER,
      uploaded_by   INTEGER NOT NULL,
      uploaded_at   TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (report_id) REFERENCES reports(id),
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS delete_requests (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type     TEXT NOT NULL CHECK(entity_type IN ('bank','report','attachment','purchase_order','po_attachment')),
      entity_id       INTEGER NOT NULL,
      entity_label    TEXT NOT NULL,
      reason          TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      requested_by    INTEGER NOT NULL,
      requested_at    TEXT NOT NULL DEFAULT (datetime('now')),
      assigned_to     INTEGER,
      reviewed_by     INTEGER,
      review_comment  TEXT,
      reviewed_at     TEXT,
      acknowledged_at TEXT,
      FOREIGN KEY (requested_by) REFERENCES users(id),
      FOREIGN KEY (assigned_to) REFERENCES users(id),
      FOREIGN KEY (reviewed_by) REFERENCES users(id)
    );

    -- Purchase order tracking: which bank the PO was raised against, when
    -- it was sent, when it came back, and what kind of audit it covers.
    -- Any authenticated user can add one (not master-only, unlike banks).
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      bank_id        INTEGER NOT NULL,
      po_number      TEXT,
      audit_type     TEXT,
      date_sent      TEXT,
      date_received  TEXT,
      status         TEXT NOT NULL DEFAULT 'sent' CHECK(status IN ('sent','received','pending','in_progress')),
      notes          TEXT,
      financial_year TEXT,
      created_by     INTEGER NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (bank_id) REFERENCES banks(id),
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS po_attachments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id         INTEGER NOT NULL,
      original_name TEXT NOT NULL,
      stored_name   TEXT NOT NULL,
      filesize      INTEGER,
      uploaded_by   INTEGER NOT NULL,
      uploaded_at   TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (po_id) REFERENCES purchase_orders(id),
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS activity_entries (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id        INTEGER NOT NULL,
      activity_date  TEXT NOT NULL,
      activity_time  TEXT NOT NULL,
      description    TEXT NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER,
      username    TEXT,
      action      TEXT NOT NULL,
      entity_type TEXT,
      entity_id   INTEGER,
      details     TEXT,
      ip_address  TEXT,
      timestamp   TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- A user's role column above still holds one value ('master', or a
    -- team member's original single role) for backwards compatibility and
    -- as a display fallback. The actual set of rights a team member has is
    -- this table: a maker/checker/approver account can hold more than one
    -- row here (e.g. both 'maker' and 'checker'), and every permission
    -- check for team accounts reads from here, not from users.role.
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id INTEGER NOT NULL,
      role    TEXT NOT NULL CHECK(role IN ('maker','checker','approver')),
      PRIMARY KEY (user_id, role),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_reports_bank ON reports(bank_id);
    CREATE INDEX IF NOT EXISTS idx_attachments_report ON attachments(report_id);
    CREATE INDEX IF NOT EXISTS idx_activity_user_date ON activity_entries(user_id, activity_date);
    CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
    CREATE INDEX IF NOT EXISTS idx_delete_requests_status ON delete_requests(status);
    CREATE INDEX IF NOT EXISTS idx_po_bank ON purchase_orders(bank_id);
    CREATE INDEX IF NOT EXISTS idx_po_attachments_po ON po_attachments(po_id);
  `);
}

// One-time, idempotent migration: an install from before purchase orders
// existed has a delete_requests table whose CHECK constraint doesn't allow
// entity_type = 'purchase_order' yet. SQLite can't ALTER a CHECK
// constraint in place, so this rebuilds the table with the wider
// constraint and copies every existing row across untouched. Safe to run
// repeatedly - it only acts when the old constraint is still in place.
// One-time, idempotent migration: banks used to have a simple
// active/inactive status; this widens it to a 3-stage workflow
// (schedule -> ongoing -> done). Existing data is mapped rather than
// dropped: 'active' becomes 'ongoing' (it was actively being tracked),
// 'inactive' becomes 'done' (no longer being worked). Safe to run
// repeatedly - only acts when the old constraint is still in place.
// One-time, idempotent migration: adds a financial_year column to banks,
// reports and purchase_orders. SQLite's ADD COLUMN doesn't need a table
// rebuild (unlike the CHECK-constraint migrations above), so this is a
// simple, low-risk change - existing rows just get NULL until someone
// (master, for banks) fills a year in.
function migrateFinancialYearColumns() {
  const targets = ['banks', 'reports', 'purchase_orders'];
  targets.forEach(table => {
    const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table);
    if (!exists) return; // table not created yet on a very first run - migrate() above already includes the column for fresh installs
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    const hasColumn = cols.some(c => c.name === 'financial_year');
    if (!hasColumn) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN financial_year TEXT`);
      console.log(`Added financial_year column to ${table}.`);
    }
  });
}


// Which audit types a bank is actually meant to be audited for (e.g.
// "VAPT, IS") - stored the same comma-separated way as purchase orders'
// audit_type. Used to scope the Report type choices when adding a report
// for that bank, and to scope what Report status counts (see
// computeReportStatus below) - a plain ADD COLUMN since it's a new
// nullable field, not a constraint change.
function migrateBankAuditReportTypes() {
  const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='banks'`).get();
  if (!exists) return;
  const cols = db.prepare(`PRAGMA table_info(banks)`).all();
  if (!cols.some(c => c.name === 'audit_report_types')) {
    db.exec(`ALTER TABLE banks ADD COLUMN audit_report_types TEXT`);
    console.log('Added audit_report_types column to banks.');
  }
}

function migrateBankStatusWorkflow() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='banks'").get();
  if (!row || !row.sql || row.sql.includes('schedule')) return;

  withForeignKeysOff(() => {
    db.exec(`
      ALTER TABLE banks RENAME TO banks_pre_status;

      CREATE TABLE banks (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        name           TEXT NOT NULL,
        code           TEXT,
        address        TEXT,
        contact_person TEXT,
        contact_email  TEXT,
        contact_phone  TEXT,
        notes          TEXT,
        status         TEXT NOT NULL DEFAULT 'schedule' CHECK(status IN ('schedule','ongoing','done')),
        created_by     INTEGER NOT NULL,
        created_at     TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (created_by) REFERENCES users(id)
      );

      INSERT INTO banks (id, name, code, address, contact_person, contact_email, contact_phone, notes, status, created_by, created_at, updated_at)
        SELECT id, name, code, address, contact_person, contact_email, contact_phone, notes,
          CASE status WHEN 'active' THEN 'ongoing' WHEN 'inactive' THEN 'done' ELSE 'schedule' END,
          created_by, created_at, updated_at
        FROM banks_pre_status;

      DROP TABLE banks_pre_status;
    `);
  });
  console.log("Migrated banks.status: 'active' -> 'ongoing', 'inactive' -> 'done'. Review and adjust any banks whose new status doesn't fit.");
}


// One-time, idempotent migration: banks originally only had 3 status
// values (schedule/ongoing/done), which left no way to mark a bank where
// audit work hasn't even been scheduled yet. This adds a 4th value,
// 'pending' ("not started"), used as the new default for banks going
// forward. Existing banks keep whatever status they already had - this
// only widens the CHECK constraint so the new value is legal, it doesn't
// touch any existing row. Safe to run repeatedly - only acts when the
// constraint doesn't already allow 'pending'.
function migrateBankStatusPending() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='banks'").get();
  if (!row || !row.sql || row.sql.includes('pending')) return;

  withForeignKeysOff(() => {
    db.exec(`
      ALTER TABLE banks RENAME TO banks_pre_pending;

      CREATE TABLE banks (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        name           TEXT NOT NULL,
        code           TEXT,
        address        TEXT,
        contact_person TEXT,
        contact_email  TEXT,
        contact_phone  TEXT,
        notes          TEXT,
        status         TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','schedule','ongoing','done')),
        financial_year TEXT,
        created_by     INTEGER NOT NULL,
        created_at     TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (created_by) REFERENCES users(id)
      );

      INSERT INTO banks (id, name, code, address, contact_person, contact_email, contact_phone, notes, status, financial_year, created_by, created_at, updated_at)
        SELECT id, name, code, address, contact_person, contact_email, contact_phone, notes, status, financial_year, created_by, created_at, updated_at
        FROM banks_pre_pending;

      DROP TABLE banks_pre_pending;
    `);
  });
  console.log("Migrated banks.status: added 'pending' (not started) as a 4th status value.");
}

function migratePurchaseOrderDeleteSupport() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='delete_requests'").get();
  if (!row || !row.sql || row.sql.includes('purchase_order')) return;

  withForeignKeysOff(() => {
    db.exec(`
      ALTER TABLE delete_requests RENAME TO delete_requests_pre_po;

      CREATE TABLE delete_requests (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type     TEXT NOT NULL CHECK(entity_type IN ('bank','report','attachment','purchase_order')),
        entity_id       INTEGER NOT NULL,
        entity_label    TEXT NOT NULL,
        reason          TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        requested_by    INTEGER NOT NULL,
        requested_at    TEXT NOT NULL DEFAULT (datetime('now')),
        reviewed_by     INTEGER,
        review_comment  TEXT,
        reviewed_at     TEXT,
        FOREIGN KEY (requested_by) REFERENCES users(id),
        FOREIGN KEY (reviewed_by) REFERENCES users(id)
      );

      INSERT INTO delete_requests (id, entity_type, entity_id, entity_label, reason, status, requested_by, requested_at, reviewed_by, review_comment, reviewed_at)
        SELECT id, entity_type, entity_id, entity_label, reason, status, requested_by, requested_at, reviewed_by, review_comment, reviewed_at
        FROM delete_requests_pre_po;

      DROP TABLE delete_requests_pre_po;

      CREATE INDEX IF NOT EXISTS idx_delete_requests_status ON delete_requests(status);
    `);
  });
  console.log('Migrated delete_requests table to support purchase order deletions.');
}

function migratePoAttachmentDeleteSupport() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='delete_requests'").get();
  if (!row || !row.sql || row.sql.includes('po_attachment')) return;

  withForeignKeysOff(() => {
    db.exec(`
      ALTER TABLE delete_requests RENAME TO delete_requests_pre_poatt;

      CREATE TABLE delete_requests (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type     TEXT NOT NULL CHECK(entity_type IN ('bank','report','attachment','purchase_order','po_attachment')),
        entity_id       INTEGER NOT NULL,
        entity_label    TEXT NOT NULL,
        reason          TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        requested_by    INTEGER NOT NULL,
        requested_at    TEXT NOT NULL DEFAULT (datetime('now')),
        reviewed_by     INTEGER,
        review_comment  TEXT,
        reviewed_at     TEXT,
        FOREIGN KEY (requested_by) REFERENCES users(id),
        FOREIGN KEY (reviewed_by) REFERENCES users(id)
      );

      INSERT INTO delete_requests (id, entity_type, entity_id, entity_label, reason, status, requested_by, requested_at, reviewed_by, review_comment, reviewed_at)
        SELECT id, entity_type, entity_id, entity_label, reason, status, requested_by, requested_at, reviewed_by, review_comment, reviewed_at
        FROM delete_requests_pre_poatt;

      DROP TABLE delete_requests_pre_poatt;

      CREATE INDEX IF NOT EXISTS idx_delete_requests_status ON delete_requests(status);
    `);
  });
  console.log('Migrated delete_requests table to support PO document deletions.');
}

// One-time, idempotent migration: any account created before multi-role
// support existed has exactly one role sitting in users.role - copy that
// into user_roles so their existing access keeps working unchanged. Uses
// INSERT OR IGNORE so re-running this is always safe.
function migrateExistingRoles() {
  const teamUsers = db.prepare(
    `SELECT id, role FROM users WHERE role IN ('maker','checker','approver')`
  ).all();
  const insert = db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)');
  teamUsers.forEach(u => insert.run(u.id, u.role));
}

// Delete requests can be addressed to a specific reviewer (an approver)
// instead of always landing in master's queue. Simple ADD COLUMN - no
// rebuild needed.
function migrateDeleteRequestAssignee() {
  const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='delete_requests'`).get();
  if (!exists) return;
  const cols = db.prepare(`PRAGMA table_info(delete_requests)`).all();
  if (!cols.some(c => c.name === 'assigned_to')) {
    db.exec(`ALTER TABLE delete_requests ADD COLUMN assigned_to INTEGER REFERENCES users(id)`);
    console.log('Added assigned_to column to delete_requests.');
  }
  // The requester can accept a rejection, which closes the message.
  if (!cols.some(c => c.name === 'acknowledged_at')) {
    db.exec(`ALTER TABLE delete_requests ADD COLUMN acknowledged_at TEXT`);
    console.log('Added acknowledged_at column to delete_requests.');
  }
}

// Two-factor authentication columns for users. TOTP shared secret is
// stored encrypted at rest (see lib/totp.js); recovery codes are stored
// as a JSON array of bcrypt hashes; totp_enabled flips on when the user
// confirms the first live code. Simple ADD COLUMNs - no rebuild needed.
function migrateUser2faColumns() {
  const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='users'`).get();
  if (!exists) return;
  const cols = db.prepare(`PRAGMA table_info(users)`).all();
  const add = (name, ddl) => {
    if (!cols.some(c => c.name === name)) {
      db.exec(`ALTER TABLE users ADD COLUMN ${name} ${ddl}`);
      console.log(`Added ${name} column to users.`);
    }
  };
  add('totp_secret', 'TEXT');
  add('totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
  add('recovery_codes', 'TEXT');
  // Highest TOTP time step already used - a code can only be accepted once.
  add('totp_last_step', 'INTEGER');
}

// Session invalidation counter: bumped on password change/reset and on
// master 2FA resets. requireAuth (middleware/auth.js) destroys any session
// whose stored version no longer matches, so a password change made
// anywhere immediately logs out every other session for that user.
function migrateAuthVersionColumn() {
  const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='users'`).get();
  if (!exists) return;
  const cols = db.prepare(`PRAGMA table_info(users)`).all();
  if (!cols.some(c => c.name === 'auth_version')) {
    db.exec(`ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0`);
    console.log('Added auth_version column to users.');
  }
}

// Fresh-install master password: NEVER a known default. When the operator
// hasn't set MASTER_PASSWORD in .env, generate a random one (guaranteed to
// mix upper/lower/digit/symbol) and print it once to the console - that's
// the only time it exists anywhere. (Installs seeded by older versions are
// untouched: this only runs when no master account exists yet.)
function generateSeedPassword() {
  const sets = ['abcdefghjkmnpqrstuvwxyz', 'ABCDEFGHJKMNPQRSTUVWXYZ', '23456789', '!@#$%^&*'];
  const pick = (arr) => arr[crypto.randomInt(arr.length)];
  let pw = sets.map(pick).join('');
  const all = sets.join('');
  while (pw.length < 16) pw += pick(all);
  return pw.split('').sort(() => crypto.randomInt(2) - 0.5).join('');
}

function seedMaster() {
  const existing = db.prepare('SELECT id FROM users WHERE role = ?').get('master');
  if (existing) return;

  const username = process.env.MASTER_USERNAME || 'master';
  const generated = !process.env.MASTER_PASSWORD;
  const password = process.env.MASTER_PASSWORD || generateSeedPassword();
  const hash = bcrypt.hashSync(password, 10);

  db.prepare(
    `INSERT INTO users (username, password_hash, full_name, role, status)
     VALUES (?, ?, ?, 'master', 'active')`
  ).run(username, hash, 'Master Administrator');

  console.log('----------------------------------------------------');
  console.log(' Master account created');
  console.log(' Username:', username);
  console.log(' Password:', password);
  if (generated) console.log(' (randomly generated - store it somewhere safe now; it will not be shown again)');
  console.log(' Please log in and change this password immediately.');
  console.log('----------------------------------------------------');
}

function run() {
  migrate();
  recoverStuckBankRebuild();
  repairDanglingBankForeignKeys();
  migrateExistingRoles();
  migratePurchaseOrderDeleteSupport();
  migratePoAttachmentDeleteSupport();
  migrateBankStatusWorkflow();
  migrateFinancialYearColumns();
  migrateBankStatusPending();
  migrateBankAuditReportTypes();
  migratePurchaseOrderStatusFields();
  migrateUser2faColumns();
  migrateAuthVersionColumn();
  migrateDeleteRequestAssignee();
  seedMaster();
}

if (require.main === module) {
  run();
  console.log('Database ready at db/../data/audit_tracker.db');
}

module.exports = { run };
