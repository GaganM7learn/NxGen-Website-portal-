const crypto = require('crypto');
const QRCode = require('qrcode');
const config = require('../config/env');
const { getSetting, setSetting } = require('../database/database');

const portalQrCache = new Map();
const portalPngCache = new Map();

function rememberCache(cache, key, value) {
  if (cache.size >= 20) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function validatePublicUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('A valid public registration URL is required.');
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error('Invalid URL format. Please include http:// or https://.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL must start with http:// or https://.');
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalhost =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]';

  // Preserve exact path/query if provided, clean trailing slash only on root
  const normalized = parsed.pathname === '/' && !parsed.search && !parsed.hash
    ? parsed.origin
    : parsed.toString();

  return {
    url: normalized,
    isLocalhost,
  };
}

async function getActivePublicUrl() {
  const stored = await getSetting('public_user_url', config.publicUserUrl);
  try {
    return validatePublicUrl(stored);
  } catch (_) {
    return validatePublicUrl(config.publicUserUrl);
  }
}

async function updateActivePublicUrl(newUrl) {
  const validated = validatePublicUrl(newUrl);
  await setSetting('public_user_url', validated.url);
  return validated;
}

async function generateQrPayload(customUrl = null) {
  const { url, isLocalhost } = customUrl
    ? await updateActivePublicUrl(customUrl)
    : await getActivePublicUrl();

  const cached = portalQrCache.get(url);
  if (cached) {
    return {
      ...cached,
      isLocalhost,
      envDefaultUrl: config.publicUserUrl,
    };
  }

  const qrOptions = {
    errorCorrectionLevel: 'H',
    margin: 3,
    width: 512,
    color: {
      dark: '#064e3b',
      light: '#ffffff',
    },
  };

  const [dataUrl, svg] = await Promise.all([
    QRCode.toDataURL(url, qrOptions),
    QRCode.toString(url, { ...qrOptions, type: 'svg' }),
  ]);

  const payload = {
    url,
    isLocalhost,
    dataUrl,
    svg,
    envDefaultUrl: config.publicUserUrl,
  };
  rememberCache(portalQrCache, url, payload);
  return payload;
}

async function generateQrPngBuffer(targetUrl = null) {
  const { url } = targetUrl ? validatePublicUrl(targetUrl) : await getActivePublicUrl();
  const cached = portalPngCache.get(url);
  if (cached) {
    return { url, buffer: cached };
  }
  const buffer = await QRCode.toBuffer(url, {
    type: 'png',
    errorCorrectionLevel: 'H',
    margin: 4,
    width: 720,
    color: {
      dark: '#064e3b',
      light: '#ffffff',
    },
  });
  rememberCache(portalPngCache, url, buffer);
  return { url, buffer };
}

function signStudentPassToken(passToken) {
  return crypto
    .createHmac('sha256', config.sessionSecret)
    .update(`NEXGEN_PASS:v1:${passToken}`)
    .digest('hex');
}

function buildStudentPassPayload(passToken) {
  const signature = signStudentPassToken(passToken);
  return `NEXGEN_PASS:v1:${passToken}:${signature}`;
}

function parseAndVerifyStudentPassQr(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new Error('Scanned QR code is empty or unreadable.');
  }
  const trimmed = rawInput.trim();
  const prefix = 'NEXGEN_PASS:v1:';
  if (!trimmed.startsWith(prefix)) {
    throw new Error('Invalid QR code. Please scan a Nexgen Student Registration QR Pass.');
  }

  const rest = trimmed.slice(prefix.length);
  const parts = rest.split(':');
  if (parts.length !== 2) {
    throw new Error('Malformed student QR pass format.');
  }

  const [passToken, providedSig] = parts;
  if (!/^[a-f0-9]{48}$/i.test(passToken) || !/^[a-f0-9]{64}$/i.test(providedSig)) {
    throw new Error('Invalid student QR pass signature format.');
  }

  const expectedSig = signStudentPassToken(passToken);
  const a = Buffer.from(providedSig.toLowerCase(), 'utf8');
  const b = Buffer.from(expectedSig.toLowerCase(), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('Student QR pass verification failed (invalid signature).');
  }

  return passToken;
}

async function generateStudentPassQr(passToken) {
  const payload = buildStudentPassPayload(passToken);
  const dataUrl = await QRCode.toDataURL(payload, {
    errorCorrectionLevel: 'M',
    margin: 3,
    width: 440,
    color: {
      dark: '#052e16',
      light: '#ffffff',
    },
  });
  return { payload, dataUrl };
}

module.exports = {
  validatePublicUrl,
  getActivePublicUrl,
  updateActivePublicUrl,
  generateQrPayload,
  generateQrPngBuffer,
  buildStudentPassPayload,
  parseAndVerifyStudentPassQr,
  generateStudentPassQr,
};
