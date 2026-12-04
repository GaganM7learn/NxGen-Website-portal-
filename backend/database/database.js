const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
let parsePgConnectionString = null;
try {
  const pgDir = path.dirname(require.resolve('pg'));
  ({ parse: parsePgConnectionString } = require(require.resolve('pg-connection-string', {
    paths: [pgDir, __dirname, path.resolve(__dirname, '..', '..')],
  })));
} catch (_) {
  parsePgConnectionString = null;
}
const bcrypt = require('bcryptjs');
const config = require('../config/env');
const { DEFAULT_HOSTS } = require('../config/hosts');
const supabaseRest = require('./supabaseRest');

let DatabaseSyncClass = null;
function getDatabaseSyncClass() {
  if (!DatabaseSyncClass) {
    try {
      ({ DatabaseSync: DatabaseSyncClass } = require('node:sqlite'));
    } catch (err) {
      const wrapped = new Error(
        `Built-in node:sqlite is unavailable in this Node runtime (${process.version}). Set POSTGRES_URL / DATABASE_URL for serverless PostgreSQL storage.`
      );
      wrapped.cause = err;
      throw wrapped;
    }
  }
  return DatabaseSyncClass;
}

let sqliteDb = null;
let pgPool = null;
let initPromise = null;
let activeMode = null;

function toPlainObject(row) {
  return row ? { ...row } : null;
}

function buildConfiguredAdminAccounts() {
  const accounts = new Map();

  // Primary super-admin from .env
  if (config.adminEmail && (config.adminPasswordHash || config.adminPassword)) {
    accounts.set(config.adminEmail, {
      email: config.adminEmail,
      passwordHash: config.adminPasswordHash || null,
      passwordPlain: config.adminPasswordHash ? null : config.adminPassword,
    });
  }

  // 30 pre-hashed unique host accounts (host1@nxgen.edu ... host30@nxgen.edu)
  for (const host of DEFAULT_HOSTS) {
    const email = host.email.trim().toLowerCase();
    accounts.set(email, {
      email,
      passwordHash: host.passwordHash,
      passwordPlain: null,
    });
  }

  // Optional custom host overrides via HOSTS_JSON environment variable
  for (const entry of config.customHosts) {
    const email = typeof entry?.email === 'string' ? entry.email.trim().toLowerCase() : '';
    if (!email) continue;
    if (entry.passwordHash) {
      accounts.set(email, { email, passwordHash: entry.passwordHash, passwordPlain: null });
    } else if (entry.password) {
      accounts.set(email, { email, passwordHash: null, passwordPlain: String(entry.password) });
    }
  }

  return Array.from(accounts.values());
}

function computeAccountFingerprint(email, material) {
  // Deterministic hash independent of runtime sessionSecret so cold starts never invalidate active sessions
  return crypto
    .createHash('sha256')
    .update(`${email}:${material}`)
    .digest('hex');
}

// =====================================================================
// SQLite Initialization & Migration
// =====================================================================
function initSqlite(dbPath = config.sqliteDbPath) {
  if (sqliteDb) return sqliteDb;

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const DatabaseSync = getDatabaseSyncClass();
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
      accepted_by TEXT NOT NULL DEFAULT '',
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
      accepted_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at INTEGER NOT NULL,
      resolved_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pending_roll ON pending_registrations(roll_number);
    CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_registrations(status);
  `);

  sqliteDb = db;
  migrateSqliteSchema();
  syncSqliteRuntimeSecret();
  syncSqliteAdmins();
  syncSqlitePublicUrl();
  sqliteDb.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  return sqliteDb;
}

function syncSqliteRuntimeSecret() {
  if (config.hasExplicitSessionSecret) return;
  const candidate = crypto.randomBytes(32).toString('hex');
  sqliteDb
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ('runtime_signing_secret', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(key) DO NOTHING`
    )
    .run(candidate);
  const row = toPlainObject(
    sqliteDb.prepare("SELECT value FROM settings WHERE key = 'runtime_signing_secret'").get()
  );
  if (row?.value) {
    config.setRuntimeSessionSecret(row.value);
  }
}

function migrateSqliteSchema() {
  const pendingCols = sqliteDb
    .prepare('PRAGMA table_info(pending_registrations)')
    .all()
    .map((c) => c.name);
  if (!pendingCols.includes('email')) {
    sqliteDb.exec("ALTER TABLE pending_registrations ADD COLUMN email TEXT NOT NULL DEFAULT '';");
  }
  if (!pendingCols.includes('accepted_by')) {
    sqliteDb.exec("ALTER TABLE pending_registrations ADD COLUMN accepted_by TEXT NOT NULL DEFAULT '';");
  }

  const studentCols = sqliteDb
    .prepare('PRAGMA table_info(students)')
    .all()
    .map((c) => c.name);
  const tableSqlRow = toPlainObject(
    sqliteDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'students'").get()
  );
  const hasUniqueRoll = Boolean(tableSqlRow?.sql && /roll_number[^,]*UNIQUE/i.test(tableSqlRow.sql));

  if (hasUniqueRoll || !studentCols.includes('email') || !studentCols.includes('accepted_by')) {
    const emailExpr = studentCols.includes('email') ? 'email' : "''";
    const acceptedByExpr = studentCols.includes('accepted_by') ? 'accepted_by' : "''";
    sqliteDb.exec('BEGIN IMMEDIATE');
    try {
      sqliteDb.exec(`
        CREATE TABLE students_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          full_name TEXT NOT NULL,
          roll_number TEXT NOT NULL,
          email TEXT NOT NULL DEFAULT '',
          section TEXT NOT NULL,
          branch TEXT NOT NULL,
          accepted_by TEXT NOT NULL DEFAULT '',
          registered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        INSERT INTO students_migrated (id, full_name, roll_number, email, section, branch, accepted_by, registered_at)
        SELECT id, full_name, roll_number, ${emailExpr}, section, branch, ${acceptedByExpr}, registered_at FROM students;
        DROP TABLE students;
        ALTER TABLE students_migrated RENAME TO students;
        CREATE INDEX IF NOT EXISTS idx_students_roll ON students(roll_number COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_students_branch ON students(branch);
        CREATE INDEX IF NOT EXISTS idx_students_section ON students(section);
        CREATE INDEX IF NOT EXISTS idx_students_registered_at ON students(registered_at);
      `);
      sqliteDb.exec('COMMIT');
    } catch (err) {
      try {
        sqliteDb.exec('ROLLBACK');
      } catch (_) {
        // ignore
      }
      throw err;
    }
  }
}

function syncSqliteAdmins() {
  const accounts = buildConfiguredAdminAccounts();
  if (accounts.length === 0) return;

  const findStmt = sqliteDb.prepare(
    'SELECT id, env_fingerprint FROM admins WHERE email = ? COLLATE NOCASE'
  );
  const updateStmt = sqliteDb.prepare(
    `UPDATE admins
     SET email = ?, password_hash = ?, env_fingerprint = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?`
  );
  const insertStmt = sqliteDb.prepare(
    'INSERT INTO admins (email, password_hash, env_fingerprint) VALUES (?, ?, ?)'
  );

  for (const acc of accounts) {
    const material = acc.passwordHash || acc.passwordPlain;
    const fingerprint = computeAccountFingerprint(acc.email, material);
    const existing = toPlainObject(findStmt.get(acc.email));

    if (existing && existing.env_fingerprint === fingerprint) {
      continue;
    }

    const hash = acc.passwordHash || bcrypt.hashSync(acc.passwordPlain, 12);
    if (existing) {
      updateStmt.run(acc.email, hash, fingerprint, existing.id);
      sqliteDb.prepare('DELETE FROM sessions WHERE admin_id = ?').run(existing.id);
    } else {
      insertStmt.run(acc.email, hash, fingerprint);
    }
  }
}

function syncSqlitePublicUrl() {
  const envUrl = config.publicUserUrl;
  const lastEnvRow = toPlainObject(
    sqliteDb.prepare('SELECT value FROM settings WHERE key = ?').get('last_env_public_url')
  );
  const currentUrlRow = toPlainObject(
    sqliteDb.prepare('SELECT value FROM settings WHERE key = ?').get('public_user_url')
  );

  if (!currentUrlRow || !lastEnvRow || lastEnvRow.value !== envUrl) {
    const upsert = sqliteDb.prepare(`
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

// =====================================================================
// PostgreSQL Initialization & Synchronization (Shared Online Storage)
// =====================================================================
function buildPostgresPoolConfig(connectionString) {
  const isLocalPg =
    connectionString.includes('localhost') ||
    connectionString.includes('127.0.0.1');
  const ssl = isLocalPg ? false : { rejectUnauthorized: false };
  try {
    const parsed = parsePgConnectionString
      ? parsePgConnectionString(connectionString)
      : null;
    if (parsed && parsed.host) {
      const poolConfig = {
        ...parsed,
        max: 15,
        idleTimeoutMillis: 20000,
        connectionTimeoutMillis: 10000,
        ssl,
      };
      if (parsed.port) {
        poolConfig.port = Number.parseInt(parsed.port, 10);
      }
      return poolConfig;
    }
  } catch (_) {
    // fallback to raw connectionString
  }
  return {
    connectionString,
    max: 15,
    idleTimeoutMillis: 20000,
    connectionTimeoutMillis: 10000,
    ssl,
  };
}

async function initPostgres() {
  if (pgPool) return pgPool;

  const pool = new Pool(buildPostgresPoolConfig(config.postgresUrl));
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(78451234)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS students (
        id SERIAL PRIMARY KEY,
        full_name TEXT NOT NULL,
        roll_number TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        section TEXT NOT NULL,
        branch TEXT NOT NULL,
        accepted_by TEXT NOT NULL DEFAULT '',
        registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE students ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
      ALTER TABLE students ADD COLUMN IF NOT EXISTS accepted_by TEXT NOT NULL DEFAULT '';
      ALTER TABLE students DROP CONSTRAINT IF EXISTS students_roll_number_key;
      CREATE INDEX IF NOT EXISTS idx_pg_students_roll ON students ((LOWER(roll_number)));
      CREATE INDEX IF NOT EXISTS idx_pg_students_branch ON students (branch);
      CREATE INDEX IF NOT EXISTS idx_pg_students_section ON students (section);
      CREATE INDEX IF NOT EXISTS idx_pg_students_registered_at ON students (registered_at);

      CREATE TABLE IF NOT EXISTS admins (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        env_fingerprint TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_admins_email_lower ON admins ((LOWER(email)));

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        csrf_secret TEXT NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_sessions_expires_at ON sessions (expires_at);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS pending_registrations (
        id SERIAL PRIMARY KEY,
        pass_token TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        roll_number TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        section TEXT NOT NULL,
        branch TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        accepted_student_id INTEGER,
        accepted_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at BIGINT NOT NULL,
        resolved_at TIMESTAMPTZ
      );
      ALTER TABLE pending_registrations ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
      ALTER TABLE pending_registrations ADD COLUMN IF NOT EXISTS accepted_by TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS idx_pg_pending_status ON pending_registrations (status);
    `);

    await syncPostgresRuntimeSecret(client);
    await syncPostgresAdmins(client);
    await syncPostgresPublicUrl(client);
    await client.query('DELETE FROM sessions WHERE expires_at <= $1', [Date.now()]);

    await client.query('COMMIT');
    pgPool = pool;
    return pgPool;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    if (!pgPool) {
      await pool.end().catch(() => {});
    }
  }
}

async function syncPostgresRuntimeSecret(queryable = pgPool) {
  if (config.hasExplicitSessionSecret) return;
  const candidate = crypto.randomBytes(32).toString('hex');
  await queryable.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ('runtime_signing_secret', $1, NOW())
     ON CONFLICT (key) DO NOTHING`,
    [candidate]
  );
  const res = await queryable.query(
    "SELECT value FROM settings WHERE key = 'runtime_signing_secret'"
  );
  if (res.rows[0]?.value) {
    config.setRuntimeSessionSecret(res.rows[0].value);
  }
}

async function syncPostgresAdmins(queryable = pgPool) {
  const accounts = buildConfiguredAdminAccounts();
  if (accounts.length === 0) return;

  const existingRows = await queryable.query(
    'SELECT id, LOWER(email) AS email_lower, env_fingerprint FROM admins'
  );
  const existingMap = new Map(
    existingRows.rows.map((r) => [r.email_lower, r])
  );

  for (const acc of accounts) {
    const material = acc.passwordHash || acc.passwordPlain;
    const fingerprint = computeAccountFingerprint(acc.email, material);
    const existing = existingMap.get(acc.email.toLowerCase());

    if (existing && existing.env_fingerprint === fingerprint) {
      continue;
    }

    const hash = acc.passwordHash || bcrypt.hashSync(acc.passwordPlain, 12);
    if (existing) {
      await queryable.query(
        'UPDATE admins SET email = $1, password_hash = $2, env_fingerprint = $3, updated_at = NOW() WHERE id = $4',
        [acc.email, hash, fingerprint, existing.id]
      );
      await queryable.query('DELETE FROM sessions WHERE admin_id = $1', [existing.id]);
    } else {
      await queryable.query(
        `INSERT INTO admins (email, password_hash, env_fingerprint)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [acc.email, hash, fingerprint]
      );
    }
  }
}

async function syncPostgresPublicUrl(queryable = pgPool) {
  const envUrl = config.publicUserUrl;
  const rows = await queryable.query(
    "SELECT key, value FROM settings WHERE key IN ('public_user_url', 'last_env_public_url')"
  );
  const map = new Map(rows.rows.map((r) => [r.key, r.value]));
  if (!map.has('public_user_url') || map.get('last_env_public_url') !== envUrl) {
    const upsertSql = `
      INSERT INTO settings (key, value, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `;
    await queryable.query(upsertSql, ['public_user_url', envUrl]);
    await queryable.query(upsertSql, ['last_env_public_url', envUrl]);
  }
}

// =====================================================================
// Unified Public API (Async for both SQLite and PostgreSQL)
// =====================================================================
async function initDatabase(sqlitePath = config.sqliteDbPath) {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    if (config.postgresUrl) {
      activeMode = 'postgres';
      await initPostgres();
    } else if (config.isSupabaseConfigured) {
      activeMode = 'supabase';
      await supabaseRest.initSupabase({
        accounts: buildConfiguredAdminAccounts(),
        publicUserUrl: config.publicUserUrl,
        computeFingerprint: computeAccountFingerprint,
      });
    } else {
      activeMode = 'sqlite';
      initSqlite(sqlitePath);
    }
    return { mode: activeMode };
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

function getDb() {
  return sqliteDb;
}

async function ensureReady() {
  await initDatabase();
}

async function getSetting(key, fallback = null) {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.getSetting(key, fallback);
  }
  if (activeMode === 'postgres') {
    const res = await pgPool.query('SELECT value FROM settings WHERE key = $1', [key]);
    return res.rows[0]?.value ?? fallback;
  }
  const row = toPlainObject(
    sqliteDb.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  );
  return row ? row.value : fallback;
}

async function setSetting(key, value) {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.setSetting(key, value);
  }
  if (activeMode === 'postgres') {
    await pgPool.query(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, String(value)]
    );
    return;
  }
  sqliteDb
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`
    )
    .run(key, String(value));
}

async function getAllStudentsForExport() {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.getAllStudentsForExport();
  }
  if (activeMode === 'postgres') {
    const res = await pgPool.query(`
      SELECT
        ROW_NUMBER() OVER (ORDER BY id ASC)::int AS serial_number,
        id,
        full_name,
        roll_number,
        email,
        section,
        branch,
        accepted_by,
        registered_at
      FROM students
      ORDER BY id ASC
    `);
    return res.rows.map((r) => ({
      ...r,
      registered_at:
        r.registered_at instanceof Date ? r.registered_at.toISOString() : r.registered_at,
    }));
  }

  const rows = sqliteDb
    .prepare(
      `SELECT
         ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
         id,
         full_name,
         roll_number,
         email,
         section,
         branch,
         accepted_by,
         registered_at
       FROM students
       ORDER BY id ASC`
    )
    .all();
  return rows.map((row) => ({ ...row }));
}

async function getDashboardStats() {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.getDashboardStats();
  }
  if (activeMode === 'postgres') {
    const res = await pgPool.query(`
      SELECT
        COUNT(*)::int AS "totalStudents",
        COALESCE(SUM(CASE WHEN branch = 'CSE' THEN 1 ELSE 0 END), 0)::int AS "cseStudents",
        COALESCE(SUM(CASE WHEN branch = 'AI/ML' THEN 1 ELSE 0 END), 0)::int AS "aimlStudents",
        COALESCE(SUM(CASE WHEN branch NOT IN ('CSE', 'AI/ML') THEN 1 ELSE 0 END), 0)::int AS "otherBranchStudents"
      FROM students
    `);
    const row = res.rows[0] || {};
    return {
      totalStudents: Number(row.totalStudents || 0),
      cseStudents: Number(row.cseStudents || 0),
      aimlStudents: Number(row.aimlStudents || 0),
      otherBranchStudents: Number(row.otherBranchStudents || 0),
    };
  }

  const row = toPlainObject(
    sqliteDb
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

async function queryStudents({
  search = '',
  branch = '',
  section = '',
  sortBy = 'serial_number',
  sortOrder = 'desc',
  page = 1,
  limit = 10,
}) {
  await ensureReady();

  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
  const safeSortOrder = String(sortOrder).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  if (activeMode === 'supabase') {
    return supabaseRest.queryStudents({
      search,
      branch,
      section,
      sortBy,
      sortOrder,
      page,
      limit: safeLimit,
    });
  }

  if (activeMode === 'postgres') {
    const conditions = [];
    const params = [];

    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      const idx = params.length;
      conditions.push(
        `(full_name ILIKE $${idx} OR roll_number ILIKE $${idx} OR email ILIKE $${idx} OR accepted_by ILIKE $${idx})`
      );
    }
    if (branch && branch !== 'ALL') {
      params.push(branch);
      conditions.push(`branch = $${params.length}`);
    }
    if (section && section !== 'ALL') {
      params.push(section);
      conditions.push(`section = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const pgSortMap = {
      serial_number: 'serial_number',
      full_name: 'LOWER(full_name)',
      roll_number: 'LOWER(roll_number)',
      email: 'LOWER(email)',
      section: 'LOWER(section)',
      branch: 'LOWER(branch)',
      accepted_by: 'LOWER(accepted_by)',
      registered_at: 'registered_at',
    };
    const sortCol = pgSortMap[sortBy] || 'serial_number';

    const countRes = await pgPool.query(
      `WITH numbered AS (
         SELECT
           ROW_NUMBER() OVER (ORDER BY id ASC)::int AS serial_number,
           id, full_name, roll_number, email, section, branch, accepted_by, registered_at
         FROM students
       )
       SELECT COUNT(*)::int AS total FROM numbered ${whereClause}`,
      params
    );
    const filteredTotal = Number(countRes.rows[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(filteredTotal / safeLimit));
    const safePage = Math.min(totalPages, Math.max(1, Number.parseInt(page, 10) || 1));
    const offset = (safePage - 1) * safeLimit;

    const listParams = [...params, safeLimit, offset];
    const rowsRes = await pgPool.query(
      `WITH numbered AS (
         SELECT
           ROW_NUMBER() OVER (ORDER BY id ASC)::int AS serial_number,
           id, full_name, roll_number, email, section, branch, accepted_by, registered_at
         FROM students
       )
       SELECT serial_number, id, full_name, roll_number, email, section, branch, accepted_by, registered_at
       FROM numbered
       ${whereClause}
       ORDER BY ${sortCol} ${safeSortOrder}, id ${safeSortOrder}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    return {
      students: rowsRes.rows.map((r) => ({
        ...r,
        registered_at:
          r.registered_at instanceof Date ? r.registered_at.toISOString() : r.registered_at,
      })),
      pagination: {
        page: safePage,
        limit: safeLimit,
        totalItems: filteredTotal,
        totalPages,
      },
    };
  }

  // SQLite query
  const conditions = [];
  const params = [];

  if (search && search.trim()) {
    const pattern = `%${search.trim()}%`;
    conditions.push(
      '(full_name LIKE ? COLLATE NOCASE OR roll_number LIKE ? COLLATE NOCASE OR email LIKE ? COLLATE NOCASE OR accepted_by LIKE ? COLLATE NOCASE)'
    );
    params.push(pattern, pattern, pattern, pattern);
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
    accepted_by: 'accepted_by COLLATE NOCASE',
    registered_at: 'registered_at',
  };
  const safeSortColumn = sortColumnMap[sortBy] || 'serial_number';

  const countRow = toPlainObject(
    sqliteDb
      .prepare(
        `WITH numbered AS (
           SELECT
             ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
             id, full_name, roll_number, email, section, branch, accepted_by, registered_at
           FROM students
         )
         SELECT COUNT(*) AS filteredTotal FROM numbered ${whereClause}`
      )
      .get(...params)
  );

  const filteredTotal = Number(countRow?.filteredTotal || 0);
  const totalPages = Math.max(1, Math.ceil(filteredTotal / safeLimit));
  const safePage = Math.min(totalPages, Math.max(1, Number.parseInt(page, 10) || 1));
  const offset = (safePage - 1) * safeLimit;

  const rows = sqliteDb
    .prepare(
      `WITH numbered AS (
         SELECT
           ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
           id, full_name, roll_number, email, section, branch, accepted_by, registered_at
         FROM students
       )
       SELECT serial_number, id, full_name, roll_number, email, section, branch, accepted_by, registered_at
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

async function findAdminByEmail(email) {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.findAdminByEmail(email);
  }
  if (activeMode === 'postgres') {
    const res = await pgPool.query(
      'SELECT id, email, password_hash FROM admins WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [email]
    );
    return res.rows[0] ? { ...res.rows[0] } : null;
  }
  const row = sqliteDb
    .prepare('SELECT id, email, password_hash FROM admins WHERE email = ? COLLATE NOCASE')
    .get(email);
  return toPlainObject(row);
}

async function createSession({ adminId, email, ipAddress, userAgent }) {
  await ensureReady();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const csrfSecret = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + config.sessionTtlMs;

  if (activeMode === 'supabase') {
    await supabaseRest.createSession({
      tokenHash,
      adminId,
      email,
      csrfSecret,
      ipAddress,
      userAgent,
      expiresAt,
    });
    return { rawToken, csrfSecret, expiresAt };
  }

  if (activeMode === 'postgres') {
    await pgPool.query(
      `INSERT INTO sessions (token_hash, admin_id, email, csrf_secret, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tokenHash, adminId, email, csrfSecret, ipAddress || '', userAgent || '', expiresAt]
    );
    return { rawToken, csrfSecret, expiresAt };
  }

  sqliteDb
    .prepare(
      `INSERT INTO sessions (token_hash, admin_id, email, csrf_secret, ip_address, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(tokenHash, adminId, email, csrfSecret, ipAddress || '', userAgent || '', expiresAt);

  return { rawToken, csrfSecret, expiresAt };
}

async function findValidSession(rawToken) {
  if (!rawToken) return null;
  await ensureReady();
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  if (activeMode === 'supabase') {
    return supabaseRest.findValidSession(tokenHash);
  }

  if (activeMode === 'postgres') {
    const res = await pgPool.query(
      `SELECT token_hash, admin_id, email, csrf_secret, expires_at
       FROM sessions
       WHERE token_hash = $1 AND expires_at > $2`,
      [tokenHash, Date.now()]
    );
    return res.rows[0] ? { ...res.rows[0] } : null;
  }

  const row = toPlainObject(
    sqliteDb
      .prepare(
        `SELECT token_hash, admin_id, email, csrf_secret, expires_at
         FROM sessions
         WHERE token_hash = ? AND expires_at > ?`
      )
      .get(tokenHash, Date.now())
  );
  return row;
}

async function deleteSession(rawToken) {
  if (!rawToken) return;
  await ensureReady();
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  if (activeMode === 'supabase') {
    await supabaseRest.deleteSession(tokenHash);
    return;
  }
  if (activeMode === 'postgres') {
    await pgPool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    return;
  }
  sqliteDb.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

async function purgeExpiredSessions() {
  await ensureReady();
  const now = Date.now();
  const cutoffIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();

  if (activeMode === 'supabase') {
    return supabaseRest.purgeExpiredSessions();
  }

  if (activeMode === 'postgres') {
    await pgPool.query('DELETE FROM sessions WHERE expires_at <= $1', [now]);
    await pgPool.query(
      `DELETE FROM pending_registrations
       WHERE (status = 'pending' AND expires_at <= $1)
          OR (status IN ('superseded', 'rejected') AND created_at < $2)`,
      [now, cutoffIso]
    );
    return;
  }

  sqliteDb.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  sqliteDb
    .prepare(
      `DELETE FROM pending_registrations
       WHERE (status = 'pending' AND expires_at <= ?)
          OR (status IN ('superseded', 'rejected') AND created_at < ?)`
    )
    .run(now, cutoffIso);
}

function startDatabaseMaintenance() {
  const timer = setInterval(() => {
    purgeExpiredSessions().catch((err) => {
      console.warn('[DB Maintenance] Cleanup warning:', err.message);
    });
  }, 10 * 60 * 1000);
  timer.unref();
  return timer;
}

async function createPendingRegistration({ fullName, rollNumber, email = '', section, branch }) {
  await ensureReady();
  const passToken = crypto.randomBytes(24).toString('hex');
  const createdAt = new Date().toISOString();
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;

  if (activeMode === 'supabase') {
    return supabaseRest.createPendingRegistration({
      passToken,
      fullName,
      rollNumber,
      email,
      section,
      branch,
      createdAt,
      expiresAt,
    });
  }

  if (activeMode === 'postgres') {
    const res = await pgPool.query(
      `INSERT INTO pending_registrations
       (pass_token, full_name, roll_number, email, section, branch, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)
       RETURNING id, pass_token, full_name, roll_number, email, section, branch, status, created_at, expires_at`,
      [passToken, fullName, rollNumber, email, section, branch, createdAt, expiresAt]
    );
    const r = res.rows[0];
    return {
      ...r,
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    };
  }

  sqliteDb
    .prepare(
      `INSERT INTO pending_registrations
       (pass_token, full_name, roll_number, email, section, branch, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
    )
    .run(passToken, fullName, rollNumber, email, section, branch, createdAt, expiresAt);

  return toPlainObject(
    sqliteDb
      .prepare(
        `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, created_at, expires_at
         FROM pending_registrations
         WHERE pass_token = ?`
      )
      .get(passToken)
  );
}

async function findPendingRegistrationByToken(passToken) {
  if (!passToken) return null;
  await ensureReady();

  if (activeMode === 'supabase') {
    return supabaseRest.findPendingRegistrationByToken(passToken);
  }

  if (activeMode === 'postgres') {
    const res = await pgPool.query(
      `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, accepted_student_id, accepted_by, created_at, expires_at, resolved_at
       FROM pending_registrations
       WHERE pass_token = $1`,
      [passToken]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      ...r,
      expires_at: Number(r.expires_at),
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      resolved_at: r.resolved_at instanceof Date ? r.resolved_at.toISOString() : r.resolved_at,
    };
  }

  const row = sqliteDb
    .prepare(
      `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, accepted_student_id, accepted_by, created_at, expires_at, resolved_at
       FROM pending_registrations
       WHERE pass_token = ?`
    )
    .get(passToken);
  return toPlainObject(row);
}

async function getPendingRegistrationStatus(passToken) {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.getPendingRegistrationStatus(passToken);
  }
  const pending = await findPendingRegistrationByToken(passToken);
  if (!pending) return null;

  let serialNumber = null;
  if (pending.status === 'accepted' && pending.accepted_student_id) {
    if (activeMode === 'postgres') {
      const res = await pgPool.query(
        `WITH numbered AS (
           SELECT ROW_NUMBER() OVER (ORDER BY id ASC)::int AS serial_number, id
           FROM students
         )
         SELECT serial_number FROM numbered WHERE id = $1`,
        [pending.accepted_student_id]
      );
      serialNumber = res.rows[0]?.serial_number ?? null;
    } else {
      const row = toPlainObject(
        sqliteDb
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
  }

  const isExpired = pending.status === 'pending' && Number(pending.expires_at) <= Date.now();
  return {
    status: isExpired ? 'expired' : pending.status,
    serialNumber,
    acceptedBy: pending.accepted_by || '',
    resolvedAt: pending.resolved_at,
  };
}

async function acceptPendingRegistration(passToken, hostEmail = '') {
  await ensureReady();
  const now = new Date().toISOString();

  if (activeMode === 'supabase') {
    return supabaseRest.acceptPendingRegistration(passToken, hostEmail);
  }

  if (activeMode === 'postgres') {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const pRes = await client.query(
        `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, accepted_by, expires_at
         FROM pending_registrations
         WHERE pass_token = $1
         FOR UPDATE`,
        [passToken]
      );
      const pending = pRes.rows[0];
      if (!pending) {
        const err = new Error('Student QR pass not found.');
        err.status = 404;
        throw err;
      }
      if (pending.status === 'accepted') {
        const by = pending.accepted_by ? ` by ${pending.accepted_by}` : '';
        const err = new Error(`This student QR pass has already been accepted and saved${by}.`);
        err.status = 409;
        throw err;
      }
      if (pending.status !== 'pending') {
        const err = new Error(`This QR pass is ${pending.status} and cannot be accepted.`);
        err.status = 400;
        throw err;
      }
      if (Number(pending.expires_at) <= Date.now()) {
        const err = new Error('This QR pass has expired. Please ask the student to submit again.');
        err.status = 410;
        throw err;
      }

      const insRes = await client.query(
        `INSERT INTO students (full_name, roll_number, email, section, branch, accepted_by, registered_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          pending.full_name,
          pending.roll_number,
          pending.email || '',
          pending.section,
          pending.branch,
          hostEmail,
          now,
        ]
      );
      const insertedId = insRes.rows[0].id;

      await client.query(
        `UPDATE pending_registrations
         SET status = 'accepted', accepted_student_id = $1, accepted_by = $2, resolved_at = $3
         WHERE id = $4`,
        [insertedId, hostEmail, now, pending.id]
      );

      await client.query('COMMIT');

      const rowRes = await pgPool.query(
        `WITH numbered AS (
           SELECT
             ROW_NUMBER() OVER (ORDER BY id ASC)::int AS serial_number,
             id, full_name, roll_number, email, section, branch, accepted_by, registered_at
           FROM students
         )
         SELECT serial_number, id, full_name, roll_number, email, section, branch, accepted_by, registered_at
         FROM numbered
         WHERE id = $1`,
        [insertedId]
      );
      const r = rowRes.rows[0];
      return {
        ...r,
        registered_at: r.registered_at instanceof Date ? r.registered_at.toISOString() : r.registered_at,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // SQLite atomic transaction
  let insertedId = null;
  sqliteDb.exec('BEGIN IMMEDIATE');
  try {
    const pending = toPlainObject(
      sqliteDb
        .prepare(
          `SELECT id, pass_token, full_name, roll_number, email, section, branch, status, accepted_by, expires_at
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
      const by = pending.accepted_by ? ` by ${pending.accepted_by}` : '';
      const err = new Error(`This student QR pass has already been accepted and saved${by}.`);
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

    const insertRes = sqliteDb
      .prepare(
        `INSERT INTO students (full_name, roll_number, email, section, branch, accepted_by, registered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pending.full_name,
        pending.roll_number,
        pending.email || '',
        pending.section,
        pending.branch,
        hostEmail,
        now
      );

    insertedId = Number(insertRes.lastInsertRowid);

    sqliteDb
      .prepare(
        `UPDATE pending_registrations
         SET status = 'accepted', accepted_student_id = ?, accepted_by = ?, resolved_at = ?
         WHERE id = ?`
      )
      .run(insertedId, hostEmail, now, pending.id);

    sqliteDb.exec('COMMIT');
  } catch (err) {
    try {
      sqliteDb.exec('ROLLBACK');
    } catch (_) {
      // ignore if already rolled back
    }
    throw err;
  }

  const row = sqliteDb
    .prepare(
      `WITH numbered AS (
         SELECT
           ROW_NUMBER() OVER (ORDER BY id ASC) AS serial_number,
           id, full_name, roll_number, email, section, branch, accepted_by, registered_at
         FROM students
       )
       SELECT serial_number, id, full_name, roll_number, email, section, branch, accepted_by, registered_at
       FROM numbered
       WHERE id = ?`
    )
    .get(insertedId);

  return toPlainObject(row);
}

async function rejectPendingRegistration(passToken, hostEmail = '') {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.rejectPendingRegistration(passToken, hostEmail);
  }
  const now = new Date().toISOString();
  const pending = await findPendingRegistrationByToken(passToken);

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

  if (activeMode === 'postgres') {
    await pgPool.query(
      `UPDATE pending_registrations
       SET status = 'rejected', accepted_by = $1, resolved_at = $2
       WHERE pass_token = $3 AND status = 'pending'`,
      [hostEmail, now, passToken]
    );
  } else {
    sqliteDb
      .prepare(
        `UPDATE pending_registrations
         SET status = 'rejected', accepted_by = ?, resolved_at = ?
         WHERE pass_token = ? AND status = 'pending'`
      )
      .run(hostEmail, now, passToken);
  }

  return { passToken, status: 'rejected', resolvedAt: now };
}

async function getPendingCount() {
  await ensureReady();
  if (activeMode === 'supabase') {
    return supabaseRest.getPendingCount();
  }
  if (activeMode === 'postgres') {
    const res = await pgPool.query(
      `SELECT COUNT(*)::int AS "pendingCount"
       FROM pending_registrations
       WHERE status = 'pending' AND expires_at > $1`,
      [Date.now()]
    );
    return Number(res.rows[0]?.pendingCount || 0);
  }
  const row = toPlainObject(
    sqliteDb
      .prepare(
        `SELECT COUNT(*) AS pendingCount
         FROM pending_registrations
         WHERE status = 'pending' AND expires_at > ?`
      )
      .get(Date.now())
  );
  return Number(row?.pendingCount || 0);
}

async function closeDatabase() {
  if (pgPool) {
    await pgPool.end().catch(() => {});
    pgPool = null;
  }
  if (sqliteDb) {
    try {
      sqliteDb.close();
    } catch (_) {
      // ignore
    }
    sqliteDb = null;
  }
  initPromise = null;
  activeMode = null;
}

module.exports = {
  initDatabase,
  ensureReady,
  getDb,
  closeDatabase,
  getSetting,
  setSetting,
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
