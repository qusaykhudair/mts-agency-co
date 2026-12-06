'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });

const db = new DatabaseSync(config.dbFile);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
`);

// Each entry upgrades the schema by one version (tracked in PRAGMA user_version).
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT,
    google_sub    TEXT UNIQUE,
    avatar_url    TEXT,
    wa_country    TEXT,
    wa_dial       TEXT,
    wa_number     TEXT,
    wa_e164       TEXT,
    role          TEXT NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer', 'seller', 'admin')),
    store_name    TEXT,
    is_blocked    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    last_login_at TEXT
  );

  CREATE TABLE sessions (
    id         TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    ip         TEXT,
    user_agent TEXT
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE currencies (
    code       TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    symbol     TEXT NOT NULL,
    rate       REAL NOT NULL CHECK (rate > 0),
    decimals   INTEGER NOT NULL DEFAULT 2,
    is_base    INTEGER NOT NULL DEFAULT 0,
    is_active  INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE categories (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    slug        TEXT NOT NULL UNIQUE,
    icon        TEXT NOT NULL DEFAULT 'fa-solid fa-layer-group',
    description TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    is_active   INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE platforms (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    slug        TEXT NOT NULL UNIQUE,
    category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    logo_url    TEXT,
    color1      TEXT NOT NULL DEFAULT '#3E7BFF',
    color2      TEXT NOT NULL DEFAULT '#1B3FBF',
    description TEXT,
    is_featured INTEGER NOT NULL DEFAULT 0,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    is_active   INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE products (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id               INTEGER NOT NULL REFERENCES users(id),
    category_id             INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    platform_id             INTEGER REFERENCES platforms(id) ON DELETE SET NULL,
    title                   TEXT NOT NULL,
    slug                    TEXT NOT NULL UNIQUE,
    short_description       TEXT,
    description             TEXT,
    features                TEXT NOT NULL DEFAULT '[]',
    activation_steps        TEXT NOT NULL DEFAULT '[]',
    cover_url               TEXT,
    badge                   TEXT,
    delivery_method         TEXT NOT NULL DEFAULT 'account',
    delivery_time           TEXT,
    warranty                TEXT,
    region_note             TEXT,
    buyer_input_label       TEXT,
    buyer_input_placeholder TEXT,
    offer_ends_at           TEXT,
    is_active               INTEGER NOT NULL DEFAULT 1,
    is_featured             INTEGER NOT NULL DEFAULT 0,
    sales_count             INTEGER NOT NULL DEFAULT 0,
    views                   INTEGER NOT NULL DEFAULT 0,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_products_category ON products(category_id);
  CREATE INDEX idx_products_platform ON products(platform_id);
  CREATE INDEX idx_products_seller ON products(seller_id);

  CREATE TABLE product_plans (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id    INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    duration_days INTEGER,
    price         INTEGER NOT NULL CHECK (price >= 0),
    old_price     INTEGER,
    stock         INTEGER,
    is_active     INTEGER NOT NULL DEFAULT 1,
    sort_order    INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_plans_product ON product_plans(product_id);

  CREATE TABLE payment_methods (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    name                 TEXT NOT NULL,
    subtitle             TEXT,
    type                 TEXT NOT NULL DEFAULT 'bank' CHECK (type IN ('bank', 'wallet')),
    icon                 TEXT NOT NULL DEFAULT 'fa-solid fa-building-columns',
    color                TEXT NOT NULL DEFAULT '#2457E8',
    logo_url             TEXT,
    currency_code        TEXT NOT NULL REFERENCES currencies(code),
    details              TEXT NOT NULL DEFAULT '[]',
    instructions         TEXT,
    sender_account_label TEXT NOT NULL DEFAULT 'رقم الحساب المحول منه',
    is_active            INTEGER NOT NULL DEFAULT 1,
    sort_order           INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE orders (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    code                TEXT UNIQUE,
    user_id             INTEGER NOT NULL REFERENCES users(id),
    seller_id           INTEGER REFERENCES users(id),
    product_id          INTEGER REFERENCES products(id) ON DELETE SET NULL,
    plan_id             INTEGER REFERENCES product_plans(id) ON DELETE SET NULL,
    product_title       TEXT NOT NULL,
    plan_name           TEXT NOT NULL,
    platform_name       TEXT,
    duration_days       INTEGER,
    quantity            INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
    unit_price          INTEGER NOT NULL,
    total               INTEGER NOT NULL,
    base_currency       TEXT NOT NULL,
    pay_currency        TEXT NOT NULL,
    pay_rate            REAL NOT NULL,
    pay_amount          INTEGER NOT NULL,
    payment_method_id   INTEGER REFERENCES payment_methods(id) ON DELETE SET NULL,
    payment_method_name TEXT NOT NULL,
    sender_name         TEXT NOT NULL,
    sender_account      TEXT NOT NULL,
    receipt_file        TEXT,
    receipt_mime        TEXT,
    buyer_input_label   TEXT,
    buyer_input         TEXT,
    buyer_note          TEXT,
    status              TEXT NOT NULL DEFAULT 'under_review'
                        CHECK (status IN ('under_review', 'payment_rejected', 'processing', 'delivered', 'completed', 'cancelled')),
    reject_reason       TEXT,
    delivery            TEXT,
    paid_at             TEXT,
    delivered_at        TEXT,
    expires_at          TEXT,
    completed_at        TEXT,
    cancelled_at        TEXT,
    reviewed_by         INTEGER REFERENCES users(id),
    staff_note          TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_orders_user ON orders(user_id, created_at);
  CREATE INDEX idx_orders_seller ON orders(seller_id, status);
  CREATE INDEX idx_orders_status ON orders(status, created_at);

  CREATE TABLE order_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    actor_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    type       TEXT NOT NULL,
    message    TEXT,
    is_public  INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_order_events_order ON order_events(order_id);

  CREATE TABLE reviews (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    order_id    INTEGER UNIQUE REFERENCES orders(id) ON DELETE SET NULL,
    author_name TEXT NOT NULL,
    rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment     TEXT,
    is_visible  INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_reviews_product ON reviews(product_id, is_visible);

  CREATE TABLE notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    body       TEXT,
    link       TEXT,
    icon       TEXT,
    tone       TEXT,
    is_read    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_notifications_user ON notifications(user_id, is_read, id);

  CREATE TABLE seller_applications (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    store_name  TEXT NOT NULL,
    about       TEXT,
    status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    admin_note  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at TEXT
  );
  CREATE INDEX idx_seller_apps_user ON seller_applications(user_id);
  `,
  // v2: remember how much limited stock each order holds, so releases restore exactly that.
  `
  ALTER TABLE orders ADD COLUMN stock_reserved INTEGER NOT NULL DEFAULT 0;
  `,
  // v3: MTS Agency service requests, and the "provider" role that fulfils them. SQLite cannot widen a CHECK
  // constraint in place, so "users" is rebuilt (foreign keys off, so nothing referencing it cascades).
  {
    foreignKeysOff: true,
    sql: `
  CREATE TABLE users_v3 (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT,
    google_sub    TEXT UNIQUE,
    avatar_url    TEXT,
    wa_country    TEXT,
    wa_dial       TEXT,
    wa_number     TEXT,
    wa_e164       TEXT,
    role          TEXT NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer', 'seller', 'admin', 'provider')),
    store_name    TEXT,
    is_blocked    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    last_login_at TEXT
  );
  INSERT INTO users_v3 (id, name, email, password_hash, google_sub, avatar_url, wa_country, wa_dial, wa_number, wa_e164,
                        role, store_name, is_blocked, created_at, last_login_at)
    SELECT id, name, email, password_hash, google_sub, avatar_url, wa_country, wa_dial, wa_number, wa_e164,
           role, store_name, is_blocked, created_at, last_login_at FROM users;
  DROP TABLE users;
  ALTER TABLE users_v3 RENAME TO users;

  CREATE TABLE services (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    slug       TEXT NOT NULL UNIQUE,
    icon       TEXT NOT NULL DEFAULT 'fa-solid fa-briefcase',
    summary    TEXT,
    brief_hint TEXT,
    is_active  INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE service_requests (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    code          TEXT UNIQUE,
    user_id       INTEGER NOT NULL REFERENCES users(id),
    service_id    INTEGER REFERENCES services(id) ON DELETE SET NULL,
    service_name  TEXT NOT NULL,
    title         TEXT NOT NULL,
    details       TEXT NOT NULL,
    budget        TEXT,
    deadline      TEXT,
    links         TEXT NOT NULL DEFAULT '[]',
    status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'in_progress', 'delivered', 'revision', 'completed', 'cancelled')),
    assigned_to   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    assigned_at   TEXT,
    delivered_at  TEXT,
    completed_at  TEXT,
    cancelled_at  TEXT,
    cancel_reason TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_service_requests_user ON service_requests(user_id, id);
  CREATE INDEX idx_service_requests_assignee ON service_requests(assigned_to, status);
  CREATE INDEX idx_service_requests_status ON service_requests(status, id);

  CREATE TABLE service_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id  INTEGER NOT NULL REFERENCES service_requests(id) ON DELETE CASCADE,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    type        TEXT NOT NULL,
    body        TEXT,
    links       TEXT NOT NULL DEFAULT '[]',
    is_internal INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_service_events_request ON service_events(request_id, id);

  CREATE TABLE service_files (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id    INTEGER NOT NULL REFERENCES service_requests(id) ON DELETE CASCADE,
    event_id      INTEGER REFERENCES service_events(id) ON DELETE CASCADE,
    user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
    file_name     TEXT NOT NULL UNIQUE,
    original_name TEXT NOT NULL,
    mime          TEXT NOT NULL,
    size          INTEGER NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_service_files_request ON service_files(request_id, event_id);
  `,
  },
  // v4: the shop's default wording rewritten in plain human Arabic; see src/lib/copy-v4.js.
  { run: (database) => require('./lib/copy-v4').apply(database) },
  // v5: the sample products' descriptions rewritten and checked; see src/lib/copy-v5.js.
  { run: (database) => require('./lib/copy-v5').apply(database) },
  // v6: e-mail verification codes. Accounts created before this existed count as verified.
  `
  ALTER TABLE users ADD COLUMN email_verified_at TEXT;
  UPDATE users SET email_verified_at = COALESCE(last_login_at, created_at);

  CREATE TABLE email_codes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email      TEXT NOT NULL,
    code_hash  TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    used_at    TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_email_codes_user ON email_codes(user_id, created_at);
  `,
  // v7: seller accounts. Plans get the seller's original (cost) price; every order keeps the commission
  // split it was sold under; refunds are recorded; sellers pay a monthly fee and receive payouts.
  // Seller orders from before this version get the default 20% commission on the sale price, and paid
  // orders that were later cancelled count as refunds.
  `
  ALTER TABLE product_plans ADD COLUMN cost_price INTEGER;

  ALTER TABLE orders ADD COLUMN unit_cost INTEGER;
  ALTER TABLE orders ADD COLUMN commission_rate REAL;
  ALTER TABLE orders ADD COLUMN commission_basis TEXT;
  ALTER TABLE orders ADD COLUMN commission INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN seller_net INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN refunded_at TEXT;
  ALTER TABLE orders ADD COLUMN refund_reason TEXT;
  ALTER TABLE orders ADD COLUMN refunded_by INTEGER REFERENCES users(id);
  UPDATE orders SET commission_rate = 20, commission_basis = 'sale', commission = CAST(ROUND(total * 0.2) AS INTEGER),
                    seller_net = total - CAST(ROUND(total * 0.2) AS INTEGER)
    WHERE seller_id IN (SELECT id FROM users WHERE role = 'seller');
  UPDATE orders SET refunded_at = COALESCE(cancelled_at, updated_at) WHERE status = 'cancelled' AND paid_at IS NOT NULL;
  CREATE INDEX idx_orders_paid ON orders(paid_at);

  ALTER TABLE users ADD COLUMN fee_paid_until TEXT;
  ALTER TABLE users ADD COLUMN fee_due_at TEXT;
  ALTER TABLE users ADD COLUMN fee_notice TEXT;
  UPDATE users SET fee_paid_until = datetime('now') WHERE role = 'seller';

  CREATE TABLE seller_fees (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id           INTEGER NOT NULL REFERENCES users(id),
    months              INTEGER NOT NULL DEFAULT 1 CHECK (months BETWEEN 1 AND 12),
    amount              INTEGER NOT NULL DEFAULT 0,
    currency            TEXT NOT NULL,
    base_amount         INTEGER NOT NULL DEFAULT 0,
    base_currency       TEXT NOT NULL,
    method              TEXT NOT NULL CHECK (method IN ('transfer', 'cash', 'balance', 'waived')),
    payment_method_id   INTEGER REFERENCES payment_methods(id) ON DELETE SET NULL,
    payment_method_name TEXT,
    sender_name         TEXT,
    sender_account      TEXT,
    receipt_file        TEXT,
    receipt_mime        TEXT,
    status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'void')),
    period_from         TEXT,
    period_to           TEXT,
    note                TEXT,
    reject_reason       TEXT,
    created_by          INTEGER REFERENCES users(id),
    reviewed_by         INTEGER REFERENCES users(id),
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at         TEXT
  );
  CREATE INDEX idx_seller_fees_seller ON seller_fees(seller_id, id);
  CREATE INDEX idx_seller_fees_status ON seller_fees(status, id);

  CREATE TABLE seller_payouts (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id     INTEGER NOT NULL REFERENCES users(id),
    amount        INTEGER NOT NULL CHECK (amount > 0),
    currency      TEXT NOT NULL,
    base_amount   INTEGER NOT NULL,
    base_currency TEXT NOT NULL,
    method        TEXT,
    reference     TEXT,
    note          TEXT,
    created_by    INTEGER REFERENCES users(id),
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_seller_payouts_seller ON seller_payouts(seller_id, id);
  `,
  // v8: invoices. Numbers come from a per-year counter that only ever goes up, so a number is never
  // reused, even after its invoice is deleted. Amounts are minor units of the invoice's own currency.
  // A NULL "paid" (invoices written before the field existed) counts as paid in full.
  `
  CREATE TABLE invoice_counters (
    year INTEGER PRIMARY KEY,
    seq  INTEGER NOT NULL
  );

  CREATE TABLE invoices (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    number         TEXT NOT NULL,
    year           INTEGER NOT NULL,
    seq            INTEGER NOT NULL,
    client_name    TEXT NOT NULL,
    client_contact TEXT,
    client_country TEXT,
    currency       TEXT NOT NULL,
    total          INTEGER NOT NULL CHECK (total > 0),
    paid           INTEGER CHECK (paid IS NULL OR (paid >= 0 AND paid <= total)),
    method         TEXT,
    paid_on        TEXT,
    due_on         TEXT,
    purpose        TEXT,
    service        TEXT NOT NULL,
    note           TEXT,
    issued_on      TEXT NOT NULL,
    lang           TEXT NOT NULL DEFAULT 'ar' CHECK (lang IN ('ar', 'en')),
    project_id     INTEGER REFERENCES service_requests(id) ON DELETE SET NULL,
    search_text    TEXT NOT NULL DEFAULT '',
    created_by     INTEGER REFERENCES users(id),
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (year, seq)
  );
  CREATE UNIQUE INDEX idx_invoices_number ON invoices(number);
  CREATE INDEX idx_invoices_issued ON invoices(issued_on, id);
  CREATE INDEX idx_invoices_project ON invoices(project_id);
  `,
  // v9: every e-mail the store sends (verification codes, the admin's test messages), so the admin can see
  // that a code went out and what Gmail said when it did not. Rows older than 90 days are dropped.
  `
  CREATE TABLE mail_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL,
    to_email   TEXT NOT NULL,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    transport  TEXT NOT NULL,
    ok         INTEGER NOT NULL,
    error      TEXT,
    message_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_mail_log_created ON mail_log(created_at);
  `,
  // v10: "forgot password" codes, apart from the e-mail verification codes so neither can stand in for the other.
  // Only a salted hash of each code is stored.
  `
  CREATE TABLE password_resets (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    used_at    TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_password_resets_user ON password_resets(user_id, created_at);
  `,
  // v11: a PDF copy of every invoice in Google Drive. drive_rev goes up on every edit and drive_done is the
  // revision last uploaded, so an invoice waits for upload while drive_done < drive_rev. A deleted invoice
  // leaves a row in drive_removed: its file moves to a "deleted" folder instead of disappearing.
  `
  ALTER TABLE invoices ADD COLUMN drive_file_id TEXT;
  ALTER TABLE invoices ADD COLUMN drive_rev INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE invoices ADD COLUMN drive_done INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE invoices ADD COLUMN drive_error TEXT;

  CREATE TABLE drive_removed (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id     TEXT,
    number      TEXT NOT NULL,
    client_name TEXT NOT NULL,
    currency    TEXT NOT NULL,
    total       INTEGER NOT NULL,
    issued_on   TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at  TEXT NOT NULL DEFAULT (datetime('now')),
    moved_at    TEXT
  );
  `,
  // v12: store email subject in mail_log so sent notifications and admin campaigns are identifiable in history.
  `
  ALTER TABLE mail_log ADD COLUMN subject TEXT;
  `,
];

function migrate() {
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  const fkProblems = () => db.prepare('PRAGMA foreign_key_check').all().length;
  for (let v = current; v < MIGRATIONS.length; v++) {
    const step = typeof MIGRATIONS[v] === 'string' ? { sql: MIGRATIONS[v] } : MIGRATIONS[v];
    // PRAGMA foreign_keys is ignored inside a transaction, so it is switched around BEGIN/COMMIT.
    if (step.foreignKeysOff) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      const before = step.foreignKeysOff ? fkProblems() : 0;
      if (step.run) step.run(db);
      else db.exec(step.sql);
      if (step.foreignKeysOff && fkProblems() > before) throw new Error(`Migration ${v + 1} would break foreign keys`);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally {
      if (step.foreignKeysOff) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

// node:sqlite only binds null/number/bigint/string/buffer — normalise everything else.
function norm(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return toSql(v);
  return v;
}
function normParams(params) {
  if (params.length === 1 && params[0] && typeof params[0] === 'object' && !Buffer.isBuffer(params[0]) && !(params[0] instanceof Date)) {
    const out = {};
    for (const [k, v] of Object.entries(params[0])) out[k] = norm(v);
    return [out];
  }
  return params.map(norm);
}

const cache = new Map();
function prep(sql) {
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

const get = (sql, ...params) => prep(sql).get(...normParams(params));
const all = (sql, ...params) => prep(sql).all(...normParams(params));
const run = (sql, ...params) => prep(sql).run(...normParams(params));

function tx(fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

// SQLite's datetime('now') format (UTC): "YYYY-MM-DD HH:MM:SS".
function toSql(date = new Date()) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}
function fromSql(value) {
  if (!value) return null;
  let s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00Z';
  else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s)) s = s.replace(' ', 'T') + 'Z';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

module.exports = { db, MIGRATIONS, migrate, get, all, run, tx, toSql, fromSql };
