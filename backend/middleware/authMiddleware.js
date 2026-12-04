const crypto = require('crypto');
const config = require('../config/env');
const { findValidSession } = require('../database/database');

const SESSION_COOKIE_NAME = 'nx_admin_session';
const CSRF_COOKIE_NAME = 'nx_csrf';

function isHttpsRequest(req) {
  if (!req) return false;
  if (req.secure) return true;
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    return forwardedProto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return Boolean(config.isVercel);
}

function isCrossSiteRequest(req) {
  if (config.cookieCrossSite) return true;
  if (!isHttpsRequest(req)) return false;

  const origin = req?.get?.('origin');
  const rawHost = req?.get?.('x-forwarded-host') || req?.get?.('host');
  if (!origin || !rawHost) return false;

  const reqHost = rawHost.split(',')[0].trim().toLowerCase();
  try {
    return new URL(origin).host.toLowerCase() !== reqHost;
  } catch (_) {
    return false;
  }
}

function buildCookieOptions(req, { includeMaxAge = true } = {}) {
  const https = isHttpsRequest(req);
  const crossSite = isCrossSiteRequest(req);
  const options = {
    httpOnly: true,
    sameSite: crossSite ? 'none' : 'lax',
    secure: crossSite ? true : https,
    path: '/',
  };
  if (config.cookieDomain) {
    options.domain = config.cookieDomain;
  }
  if (includeMaxAge) {
    options.maxAge = config.sessionTtlMs;
  }
  return options;
}

function getSessionCookieOptions(req) {
  return buildCookieOptions(req, { includeMaxAge: true });
}

function getClearSessionCookieOptions(req) {
  return buildCookieOptions(req, { includeMaxAge: false });
}

function getCsrfCookieOptions(req) {
  return buildCookieOptions(req, { includeMaxAge: true });
}

function signCsrfValue(nonce) {
  const sig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(nonce)
    .digest('hex');
  return `${nonce}.${sig}`;
}

function verifySignedCsrfValue(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [nonce, sig] = parts;
  if (!nonce || !sig) return false;
  const expected = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(nonce)
    .digest('hex');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

async function requireAdminAuth(req, res, next) {
  try {
    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    const session = await findValidSession(rawToken);
    if (!session) {
      return res.status(401).json({
        error: 'Authentication required. Please log in to access the admin portal.',
      });
    }

    req.admin = {
      id: session.admin_id,
      email: session.email,
      sessionRawToken: rawToken,
    };
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  getSessionCookieOptions,
  getClearSessionCookieOptions,
  getCsrfCookieOptions,
  signCsrfValue,
  verifySignedCsrfValue,
  requireAdminAuth,
};
