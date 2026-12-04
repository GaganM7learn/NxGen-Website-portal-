const { createApp } = require('../backend/server');
const { initDatabase } = require('../backend/database/database');

let cachedApp = null;

function sanitizeStartupError(err) {
  const code = err?.code || '';
  if (
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET'
  ) {
    return 'Unable to connect to PostgreSQL database. Check POSTGRES_URL / DATABASE_URL in Vercel Environment Variables.';
  }
  if (code === '28P01' || code === '28000') {
    return 'Database authentication failed. Check POSTGRES_URL / DATABASE_URL credentials in Vercel Environment Variables.';
  }
  return err?.message || 'Backend initialization failed.';
}

module.exports = async (req, res) => {
  try {
    await initDatabase();
    if (!cachedApp) {
      cachedApp = createApp();
    }
    return cachedApp(req, res);
  } catch (err) {
    console.error('[Vercel API] Serverless request failure:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      return res.end(
        JSON.stringify({
          code: 'SERVER_INIT_ERROR',
          error: sanitizeStartupError(err),
        })
      );
    }
    return undefined;
  }
};
