const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');
const config = require('../config/env');

let dbInstance = null;

function toPlainObject(row) {
  return row ? { ...row } : null;
}

function initDatabase(dbPath = config.sqliteDbPath) {
  if (dbInstance) return dbInstance;

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 10000;');
  db.exec('PRAGMA cache_size = -16000;');
  db.exec('PRAGMA temp_store = MEMORY;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      roll_number TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      section TEXT NOT NULL,
      branch TEXT NOT NULL,
      registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_students_roll ON students(roll_number COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_students_branch ON students(branch);
    CREATE INDEX IF NOT EXISTS idx_students_section ON students(section);
    CREATE INDEX IF NOT EXISTS idx_students_registered_at ON students(registered_at);

    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      env_fingerprint TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      admin_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      csrf_secret TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS pending_registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pass_token TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      roll_number TEXT NOT NULL COLLATE NOCASE,
      email TEXT NOT NULL DEFAULT '',
      section TEXT NOT NULL,
      branch TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      accepted_student_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at INTEGER NOT NULL,
      resolved_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pending_roll ON pending_registrations(roll_number);
    CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_registrations(status);
  `);

  dbInstance = db;
  migrateStudentsAndPendingSchema();
  syncConfiguredAdmin();
  syncDefaultPublicUrlSetting();
  purgeExpiredSessions();
  return dbInstance;
}

function migrateStudentsAndPendingSchema() {
  const db = getDb();

  // Ensure email column exists on pending_registrations
  const pendingCols = db
    .prepare('PRAGMA table_info(pending_registrations)')
    .all()
    .map((c) => c.name);
  if (!pendingCols.includes('email')) {
    db.exec("ALTER TABLE pending_registrations ADD COLUMN email TEXT NOT NULL DEFAULT '';");
  }

  // Migrate students table if it still enforces UNIQUE on roll_number or lacks email column
  const studentCols = db
    .prepare('PRAGMA table_info(students)')
    .all()
    .map((c) => c.name);
  const tableSqlRow = toPlainObject(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'students'").get()
  );
  const hasUniqueRoll = Boolean(tableSqlRow?.sql && /roll_number[^,]*UNIQUE/i.test(tableSqlRow.sql));

  if (hasUniqueRoll || !studentCols.includes('email')) {
    const emailSelect = studentCols.includes('email') ? 'email' : "''";
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE students_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          full_name TEXT NOT NULL,
          roll_number TEXT NOT NULL,
          email TEXT NOT NULL DEFAULT '',
          section TEXT NOT NULL,
          branch TEXT NOT NULL,
          registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        INSERT INTO students_migrated (id, full_name, roll_number, email, section, branch, registered_at)
        SELECT id, full_name, roll_number, ${emailSelect}, section, branch, registered_at FROM students;
        DROP TABLE students;
        ALTER TABLE students_migrated RENAME TO students;
        CREATE INDEX IF NOT EXISTS idx_students_roll ON students(roll_number COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_students_branch ON students(branch);
        CREATE INDEX IF NOT EXISTS idx_students_section ON students(section);
        CREATE INDEX IF NOT EXISTS idx_students_registered_at ON students(registered_at);
      `);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        // ignore
      }
      throw err;
    }
  }
}

function getDb() {
  if (!dbInstance) {
    return initDatabase();
  }
  return dbInstance;
}

function syncConfiguredAdmin() {
  const db = getDb();
  const email = config.adminEmail;
  const rawHash = config.adminPasswordHash;
  const rawPassword = config.adminPassword;

  if (!email || (!rawHash && !rawPassword)) {
    console.warn(
      '[Auth] ADMIN_EMAIL and ADMIN_PASSWORD (or ADMIN_PASSWORD_HASH) are not configured in .env.'
    );
    return;
  }

  const credentialMaterial = rawHash || rawPassword;
  const fingerprint = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(`${email}:${credentialMaterial}`)
    .digest('hex');

  const existing = toPlainObject(
    db.prepare('SELECT id, email, env_fingerprint FROM admins LIMIT 1').get()
  );

  if (existing && existing.env_fingerprint === fingerprint) {
    return;
  }

  const passwordHash = rawHash || bcrypt.hashSync(rawPassword, 12);

  if (existing) {
    db.prepare(
      `UPDATE admins
       SET email = ?, password_hash = ?, env_fingerprint = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    ).run(email, passwordHash, fingerprint, existing.id);
    db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(existing.id);
  } else {
    db.prepare(
      `INSERT INTO admins (email, password_hash, env_fingerprint)
       VALUES (?, ?, ?)`
    ).run(email, passwordHash, fingerprint);
  }
}

function syncDefaultPublicUrlSetting() {
  const db = getDb();
  const envUrl = config.publicUserUrl;
  const lastEnvRow = toPlainObject(
    db.prepare('SELECT value FROM settings WHERE key = ?').get('last_env_public_url')
  );
  const currentUrlRow = toPlainObject(
    db.prepare('SELECT value FROM settings WHERE key = ?').get('public_user_url')
  );

  if (!currentUrlRow || !lastEnvRow || lastEnvRow.value !== envUrl) {
    const upsert = db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    upsert.run('public_user_url', envUrl);
    upsert.run('last_env_public_url', envUrl);
  }
}

function getSetting(key, fallback = null) {
  const row = toPlainObject(
    getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key)
  );
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`
    )
    .run(key, String(value));
}

function findStudentByRollNumber(rollNumber) {
  const row = getDb()
    .prepare(
      `SELECT id, full_name, roll_number, email, section, branch, registered_at
       FROM students
       WHERE roll_number = ? COLLATE NOCASE`
    )
    .get(rollNumber);
  return toPlainObject(row);
}

function createStudent({ fullName, rollNumber, email = '', section, branch }) {
  const db = getDb();
  const registeredAt = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO students (full_name, roll_number, email, section, branch, registered_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(fullName, rollNumber, email, section, branch, registeredAt);

  const insertedId = Number(result.lastInsertRowid);
  const row = db
    .prepare(
      `WITH numbered AS (
         SELECT
           ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
           id,
           full_name,
           roll_number,
           email,
           section,
           branch,
           registered_at
         FROM students
       )
       SELECT serial_number, id, full_name, roll_number, email, section, branch, registered_at
       FROM numbered
       WHERE id = ?`
    )
    .get(insertedId);

  return toPlainObject(row);
}

function getAllStudentsForExport() {
  const rows = getDb()
    .prepare(
      `SELECT
         ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
         id,
         full_name,
         roll_number,
         email,
         section,
         branch,
         registered_at
       FROM students
       ORDER BY id ASC`
    )
    .all();
  return rows.map((row) => ({ ...row }));
}

function getDashboardStats() {
  const row = toPlainObject(
    getDb()
      .prepare(
        `SELECT
           COUNT(*) AS totalStudents,
           COALESCE(SUM(CASE WHEN branch = 'CSE' THEN 1 ELSE 0 END), 0) AS cseStudents,
           COALESCE(SUM(CASE WHEN branch = 'AI/ML' THEN 1 ELSE 0 END), 0) AS aimlStudents,
           COALESCE(SUM(CASE WHEN branch NOT IN ('CSE', 'AI/ML') THEN 1 ELSE 0 END), 0) AS otherBranchStudents
         FROM students`
      )
      .get()
  );

  return {
    totalStudents: Number(row?.totalStudents || 0),
    cseStudents: Number(row?.cseStudents || 0),
    aimlStudents: Number(row?.aimlStudents || 0),
    otherBranchStudents: Number(row?.otherBranchStudents || 0),
  };
}

function queryStudents({
  search = '',
  branch = '',
  section = '',
  sortBy = 'serial_number',
  sortOrder = 'desc',
  page = 1,
  limit = 10,
}) {
  const db = getDb();
  const conditions = [];
  const params = [];

  if (search && search.trim()) {
    const pattern = `%${search.trim()}%`;
    conditions.push(
      '(full_name LIKE ? COLLATE NOCASE OR roll_number LIKE ? COLLATE NOCASE OR email LIKE ? COLLATE NOCASE)'
    );
    params.push(pattern, pattern, pattern);
  }

  if (branch && branch !== 'ALL') {
    conditions.push('branch = ?');
    params.push(branch);
  }

  if (section && section !== 'ALL') {
    conditions.push('section = ?');
    params.push(section);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const sortColumnMap = {
    serial_number: 'serial_number',
    full_name: 'full_name COLLATE NOCASE',
    roll_number: 'roll_number COLLATE NOCASE',
    email: 'email COLLATE NOCASE',
    section: 'section COLLATE NOCASE',
    branch: 'branch COLLATE NOCASE',
    registered_at: 'registered_at',
  };
  const safeSortColumn = sortColumnMap[sortBy] || 'serial_number';
  const safeSortOrder = String(sortOrder).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const countRow = toPlainObject(
    db
      .prepare(
        `WITH numbered AS (
           SELECT
             ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
             id,
             full_name,
             roll_number,
             email,
             section,
             branch,
             registered_at
           FROM students
         )
         SELECT COUNT(*) AS filteredTotal FROM numbered ${whereClause}`
      )
      .get(...params)
  );

  const filteredTotal = Number(countRow?.filteredTotal || 0);
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
  const totalPages = Math.max(1, Math.ceil(filteredTotal / safeLimit));
  const safePage = Math.min(totalPages, Math.max(1, Number.parseInt(page, 10) || 1));
  const offset = (safePage - 1) * safeLimit;

  const rows = db
    .prepare(
      `WITH numbered AS (
         SELECT
           ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
           id,
           full_name,
           roll_number,
           email,
           section,
           branch,
           registered_at
         FROM students
       )
       SELECT serial_number, id, full_name, roll_number, email, section, branch, registered_at
       FROM numbered
       ${whereClause}
       ORDER BY ${safeSortColumn} ${safeSortOrder}, id ${safeSortOrder}
       LIMIT ? OFFSET ?`
    )
    .all(...params, safeLimit, offset)
    .map((row) => ({ ...row }));

  return {
    students: rows,
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalItems: filteredTotal,
      totalPages,
    },
  };
}

function findAdminByEmail(email) {
  const row = getDb()
    .prepare('SELECT id, email, password_hash FROM admins WHERE email = ? COLLATE NOCASE')
    .get(email);
  return toPlainObject(row);
}

function createSession({ adminId, email, ipAddress, userAgent }) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const csrfSecret = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + config.sessionTtlMs;

  getDb()
    .prepare(
      `INSERT INTO sessions (token_hash, admin_id, email, csrf_secret, ip_address, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(tokenHash, adminId, email, csrfSecret, ipAddress || '', userAgent || '', expiresAt);

  return { rawToken, csrfSecret, expiresAt };
}

function findValidSession(rawToken) {
  if (!rawToken) return null;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const row = toPlainObject(
    getDb()
      .prepare(
        `SELECT token_hash, admin_id, email, csrf_secret, expires_at
         FROM sessions
         WHERE token_hash = ? AND expires_at > ?`
      )
      .get(tokenHash, Date.now())
  );
  return row;
}

function deleteSession(rawToken) {
  if (!rawToken) return;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

function purgeExpiredSessions() {
  const now = Date.now();
  const cutoffIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const db = getDb();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare(
    `DELETE FROM pending_registrations
     WHERE (status = 'pending' AND expires_at <= ?)
        OR (status IN ('superseded', 'rejected') AND created_at < ?)`
  ).run(now, cutoffIso);
}

function startDatabaseMaintenance() {
  const timer = setInterval(() => {
    try {
      purgeExpiredSessions();
    } catch (err) {
      console.warn('[DB Maintenance] Cleanup warning:', err.message);
    }
  }, 10 * 60 * 1000);
  timer.unref();
  return timer;
}

function createPendingRegistration({ fullName, rollNumber, email = '', section, branch }) {
  const db = getDb();
  const passToken = crypto.randomBytes(24).toString('hex');
  const createdAt = new Date().toISOString();
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;

  db.prepare(
    `INSERT INTO pending_registrations
     (pass_token, full_name, roll_number, email, section, branch, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).run(passToken, fullName, rollNumber, email, section, branch, createdAt, expiresAt);

  return toPlainObject(
    db
      .prepare(
        `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, created_at, expires_at
         FROM pending_registrations
         WHERE pass_token = ?`
      )
      .get(passToken)
  );
}

function findPendingRegistrationByToken(passToken) {
  if (!passToken) return null;
  const row = getDb()
    .prepare(
      `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, accepted_student_id, created_at, expires_at, resolved_at
       FROM pending_registrations
       WHERE pass_token = ?`
    )
    .get(passToken);
  return toPlainObject(row);
}

function getPendingRegistrationStatus(passToken) {
  const pending = findPendingRegistrationByToken(passToken);
  if (!pending) return null;

  let serialNumber = null;
  if (pending.status === 'accepted' && pending.accepted_student_id) {
    const row = toPlainObject(
      getDb()
        .prepare(
          `WITH numbered AS (
             SELECT ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number, id
             FROM students
           )
           SELECT serial_number FROM numbered WHERE id = ?`
        )
        .get(pending.accepted_student_id)
    );
    serialNumber = row ? row.serial_number : null;
  }

  const isExpired = pending.status === 'pending' && pending.expires_at <= Date.now();
  return {
    status: isExpired ? 'expired' : pending.status,
    serialNumber,
    resolvedAt: pending.resolved_at,
  };
}

function acceptPendingRegistration(passToken) {
  const db = getDb();
  const now = new Date().toISOString();
  let insertedId = null;

  db.exec('BEGIN IMMEDIATE');
  try {
    const pending = toPlainObject(
      db
        .prepare(
          `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, expires_at
           FROM pending_registrations
           WHERE pass_token = ?`
        )
        .get(passToken)
    );

    if (!pending) {
      const err = new Error('Student QR pass not found.');
      err.status = 404;
      throw err;
    }

    if (pending.status === 'accepted') {
      const err = new Error('This student QR pass has already been accepted and saved.');
      err.status = 409;
      throw err;
    }

    if (pending.status !== 'pending') {
      const err = new Error(`This QR pass is ${pending.status} and cannot be accepted.`);
      err.status = 400;
      throw err;
    }

    if (pending.expires_at <= Date.now()) {
      const err = new Error('This QR pass has expired. Please ask the student to submit again.');
      err.status = 410;
      throw err;
    }

    const insertRes = db
      .prepare(
        `INSERT INTO students (full_name, roll_number, email, section, branch, registered_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        pending.full_name,
        pending.roll_number,
        pending.email || '',
        pending.section,
        pending.branch,
        now
      );

    insertedId = Number(insertRes.lastInsertRowid);

    db.prepare(
      `UPDATE pending_registrations
       SET status = 'accepted', accepted_student_id = ?, resolved_at = ?
       WHERE id = ?`
    ).run(insertedId, now, pending.id);

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch (_) {
      // ignore if already rolled back
    }
    throw err;
  }

  const row = db
    .prepare(
      `WITH numbered AS (
         SELECT
           ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
           id,
           full_name,
           roll_number,
           email,
           section,
           branch,
           registered_at
         FROM students
       )
       SELECT serial_number, id, full_name, roll_number, email, section, branch, registered_at
       FROM numbered
       WHERE id = ?`
    )
    .get(insertedId);

  return toPlainObject(row);
}

function rejectPendingRegistration(passToken) {
  const db = getDb();
  const now = new Date().toISOString();
  const pending = findPendingRegistrationByToken(passToken);
  if (!pending) {
    const err = new Error('Student QR pass not found.');
    err.status = 404;
    throw err;
  }
  if (pending.status !== 'pending') {
    const err = new Error(`This QR pass has already been ${pending.status}.`);
    err.status = 400;
    throw err;
  }

  db.prepare(
    `UPDATE pending_registrations
     SET status = 'rejected', resolved_at = ?
     WHERE pass_token = ? AND status = 'pending'`
  ).run(now, passToken);

  return { passToken, status: 'rejected', resolvedAt: now };
}

function getPendingCount() {
  const row = toPlainObject(
    getDb()
      .prepare(
        `SELECT COUNT(*) AS pendingCount
         FROM pending_registrations
         WHERE status = 'pending' AND expires_at > ?`
      )
      .get(Date.now())
  );
  return Number(row?.pendingCount || 0);
}

module.exports = {
  initDatabase,
  getDb,
  getSetting,
  setSetting,
  findStudentByRollNumber,
  createStudent,
  getAllStudentsForExport,
  getDashboardStats,
  queryStudents,
  findAdminByEmail,
  createSession,
  findValidSession,
  deleteSession,
  purgeExpiredSessions,
  startDatabaseMaintenance,
  createPendingRegistration,
  findPendingRegistrationByToken,
  getPendingRegistrationStatus,
  acceptPendingRegistration,
  rejectPendingRegistration,
  getPendingCount,
};
