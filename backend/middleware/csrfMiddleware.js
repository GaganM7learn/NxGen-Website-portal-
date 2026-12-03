const crypto = require('crypto');
const {
  CSRF_COOKIE_NAME,
  getCsrfCookieOptions,
  signCsrfValue,
  verifySignedCsrfValue,
} = require('./authMiddleware');

function issueCsrfToken(req, res) {
  const existing = req.cookies?.[CSRF_COOKIE_NAME];
  if (existing && verifySignedCsrfValue(existing)) {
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

function verifyCsrf(req, res, next) {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }

  const cookieToken = req.cookies?.[CSRF_COOKIE_NAME];
  const headerToken = req.get('x-csrf-token');

  if (!cookieToken || !headerToken) {
    return res.status(403).json({
      error: 'CSRF security token missing. Please refresh the page and try again.',
    });
  }

  if (!verifySignedCsrfValue(cookieToken)) {
    return res.status(403).json({
      error: 'Invalid CSRF security token. Please refresh the page and try again.',
    });
  }

  const a = Buffer.from(cookieToken, 'utf8');
  const b = Buffer.from(headerToken, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({
      error: 'CSRF security token mismatch. Please refresh the page and try again.',
    });
  }

  return next();
}

module.exports = {
  issueCsrfToken,
  rotateCsrfToken,
  verifyCsrf,
};
