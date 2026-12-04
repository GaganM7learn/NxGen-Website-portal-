const crypto = require('crypto');
const { ensureReady } = require('../database/database');
const {
  CSRF_COOKIE_NAME,
  getCsrfCookieOptions,
  signCsrfValue,
  verifySignedCsrfValue,
} = require('./authMiddleware');

async function issueCsrfToken(req, res) {
  await ensureReady();
  const existing = req.cookies?.[CSRF_COOKIE_NAME];
  if (existing && verifySignedCsrfValue(existing)) {
    res.cookie(CSRF_COOKIE_NAME, existing, getCsrfCookieOptions(req));
    return existing;
  }
  const nonce = crypto.randomBytes(24).toString('hex');
  const signedToken = signCsrfValue(nonce);
  res.cookie(CSRF_COOKIE_NAME, signedToken, getCsrfCookieOptions(req));
  return signedToken;
}

function rotateCsrfToken(req, res) {
  const nonce = crypto.randomBytes(24).toString('hex');
  const signedToken = signCsrfValue(nonce);
  res.cookie(CSRF_COOKIE_NAME, signedToken, getCsrfCookieOptions(req));
  return signedToken;
}

async function verifyCsrf(req, res, next) {
  try {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }

    await ensureReady();

    const cookieToken = req.cookies?.[CSRF_COOKIE_NAME];
    const headerToken = req.get('x-csrf-token');

    if (!cookieToken || !headerToken) {
      return res.status(403).json({
        code: 'CSRF_MISSING',
        error: 'CSRF security token missing. Please refresh the page and try again.',
      });
    }

    if (!verifySignedCsrfValue(cookieToken)) {
      return res.status(403).json({
        code: 'CSRF_INVALID',
        error: 'Invalid CSRF security token. Please refresh the page and try again.',
      });
    }

    const a = Buffer.from(cookieToken, 'utf8');
    const b = Buffer.from(headerToken, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({
        code: 'CSRF_MISMATCH',
        error: 'CSRF security token mismatch. Please refresh the page and try again.',
      });
    }

    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  issueCsrfToken,
  rotateCsrfToken,
  verifyCsrf,
};
