const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'malgudi_events.db');
const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    booker_name TEXT NOT NULL,
    booker_email TEXT NOT NULL,
    booker_phone TEXT NOT NULL,
    guest_names TEXT DEFAULT '',
    items_json TEXT NOT NULL,
    total_guests INTEGER NOT NULL,
    total_amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'PAYMENT_INITIATED',
    utr_number TEXT UNIQUE,
    screenshot_filename TEXT,
    screenshot_mime TEXT,
    payment_submitted_at TEXT,
    verified_at TEXT,
    verified_by TEXT,
    rejection_reason TEXT,
    ticket_signature TEXT,
    checked_in INTEGER NOT NULL DEFAULT 0,
    checked_in_at TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
  CREATE INDEX IF NOT EXISTS idx_bookings_phone ON bookings(booker_phone);
  CREATE INDEX IF NOT EXISTS idx_bookings_email ON bookings(booker_email);

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id TEXT,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    details TEXT,
    ip_address TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function logAudit({ bookingId = null, action, actor, details = '', ipAddress = '' }) {
  db.prepare(`
    INSERT INTO audit_logs (booking_id, action, actor, details, ip_address, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(bookingId, action, actor, details, ipAddress, new Date().toISOString());
}

module.exports = {
  db,
  getSetting,
  setSetting,
  logAudit,
};
