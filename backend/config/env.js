const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
dotenv.config({ path: path.join(ROOT_DIR, '.env') });

const isVercel =
  process.env.VERCEL === '1' || Boolean(process.env.VERCEL_URL);

const postgresUrl = (
  process.env.POSTGRES_URL ||
  process.env.DATABASE_URL ||
  ''
).trim();

const blobToken = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();

function resolveProjectPath(inputPath, fallbackRelative, vercelFallback) {
  if (isVercel && !inputPath) {
    return vercelFallback;
  }
  const target = (inputPath && inputPath.trim()) || fallbackRelative;
  if (isVercel && !path.isAbsolute(target) && target.startsWith('./')) {
    return vercelFallback;
  }
  return path.isAbsolute(target) ? target : path.resolve(ROOT_DIR, target);
}

function parseOrigins(raw) {
  const origins =
    raw && raw.trim()
      ? raw
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean)
      : ['http://localhost:5173', 'http://localhost:5000'];

  if (process.env.VERCEL_URL) {
    origins.push(`https://${process.env.VERCEL_URL}`);
  }
  if (process.env.VERCEL_BRANCH_URL) {
    origins.push(`https://${process.env.VERCEL_BRANCH_URL}`);
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    origins.push(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);
  }
  if (process.env.PUBLIC_USER_URL) {
    try {
      origins.push(new URL(process.env.PUBLIC_USER_URL.trim()).origin);
    } catch (_) {
      // ignore invalid URL here; qrService validates PUBLIC_USER_URL
    }
  }
  return Array.from(new Set(origins));
}

function parseHostsJson(raw) {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('[Auth] Invalid HOSTS_JSON format in environment:', err.message);
    return [];
  }
}

const explicitSessionSecret =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim();
const hasExplicitSessionSecret = Boolean(explicitSessionSecret);
let activeSessionSecret =
  explicitSessionSecret || crypto.randomBytes(32).toString('hex');

const vercelPublicUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
  ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
  : process.env.VERCEL_URL
  ? `https://${process.env.VERCEL_URL}`
  : '';

const config = {
  rootDir: ROOT_DIR,
  isVercel,
  postgresUrl,
  blobToken,
  storageMode: postgresUrl ? 'postgres' : 'sqlite',
  isEphemeralServerless: Boolean(isVercel && !postgresUrl),
  hasExplicitSessionSecret,
  port: Number.parseInt(process.env.PORT || '5000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production' || isVercel,
  adminEmail: (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  adminPasswordHash: (process.env.ADMIN_PASSWORD_HASH || '').trim(),
  customHosts: parseHostsJson(process.env.HOSTS_JSON),
  get sessionSecret() {
    return activeSessionSecret;
  },
  setRuntimeSessionSecret(secret) {
    if (!hasExplicitSessionSecret && typeof secret === 'string' && secret.trim()) {
      activeSessionSecret = secret.trim();
    }
  },
  sessionTtlMs:
    Math.max(1, Number.parseInt(process.env.SESSION_TTL_HOURS || '12', 10)) *
    60 *
    60 *
    1000,
  cookieCrossSite: String(process.env.COOKIE_CROSS_SITE || '').toLowerCase() === 'true',
  cookieDomain: (process.env.COOKIE_DOMAIN || '').trim(),
  publicUserUrl: (
    process.env.PUBLIC_USER_URL ||
    vercelPublicUrl ||
    'https://nexgen-registration.onrender.com'
  ).trim(),
  corsOrigins: parseOrigins(process.env.CORS_ORIGIN),
  sqliteDbPath: resolveProjectPath(
    process.env.SQLITE_DB_PATH,
    './backend/database/students.db',
    '/tmp/students.db'
  ),
  excelExportPath: resolveProjectPath(
    process.env.EXCEL_EXPORT_PATH,
    './exports/1.xlsx',
    '/tmp/1.xlsx'
  ),
};

module.exports = config;
