const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

const config = require('./config/env');
const { initDatabase, startDatabaseMaintenance } = require('./database/database');
const {
  syncExcelWorkbook,
  startBackgroundSyncRetry,
} = require('./services/excelService');
const { issueCsrfToken } = require('./middleware/csrfMiddleware');
const registrationRoutes = require('./routes/registrationRoutes');
const adminRoutes = require('./routes/adminRoutes');

function isOriginAllowed(origin, req) {
  if (!origin) return true;
  if (config.corsOrigins.includes(origin)) return true;

  const rawHost = req.get('x-forwarded-host') || req.get('host');
  if (!rawHost) return false;
  const reqHost = rawHost.split(',')[0].trim().toLowerCase();
  const isHttps =
    config.isVercel ||
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase() === 'https';
  const expectedProto = isHttps ? 'https:' : 'http:';

  try {
    const parsed = new URL(origin);
    return parsed.protocol === expectedProto && parsed.host.toLowerCase() === reqHost;
  } catch (_) {
    return false;
  }
}

function createApp() {
  if (config.hasIncompleteSupabaseConfig) {
    console.warn(
      '[Supabase Config Warning] SUPABASE_URL is set without SUPABASE_SERVICE_ROLE_KEY. Falling back until SUPABASE_SERVICE_ROLE_KEY is configured.'
    );
  }
  if (config.isVercel) {
    if (!config.postgresUrl && !config.isSupabaseConfigured) {
      console.warn(
        '[Vercel Config Warning] Neither POSTGRES_URL / DATABASE_URL nor SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY is configured. Admin sessions and student records will not persist across serverless instances.'
      );
    }
    if (!config.hasExplicitSessionSecret) {
      console.warn(
        '[Vercel Config Warning] SESSION_SECRET is not set. Falling back to database-persisted runtime secret.'
      );
    }
  }

  initDatabase().catch((err) => {
    console.error('[Database] Background init error:', err);
  });

  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'", ...config.corsOrigins],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  const corsDelegate = (req, callback) => {
    const origin = req.header('Origin');
    if (isOriginAllowed(origin, req)) {
      return callback(null, {
        origin: true,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'Authorization'],
        exposedHeaders: ['Content-Disposition', 'X-Excel-Sync-Count'],
      });
    }
    return callback(new Error('Origin not allowed by CORS'));
  };

  app.use(cors(corsDelegate));
  app.options('*', cors(corsDelegate));

  app.use(express.json({ limit: '64kb' }));
  app.use(cookieParser());

  // Health & CSRF endpoints
  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.status(200).json({ status: 'ok', service: 'nxgen-registration-api' });
  });

  app.get('/api/csrf-token', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Vary', 'Origin, Cookie');
      const csrfToken = await issueCsrfToken(req, res);
      return res.status(200).json({ csrfToken });
    } catch (err) {
      return next(err);
    }
  });

  // Public registration endpoint (saves student only; exposes no records)
  app.use('/api/registrations', registrationRoutes);

  // Protected admin API routes
  app.use('/api/admin', adminRoutes);

  // Serve production frontend bundle if built (allows single-host Node deployment)
  const distDir = path.join(config.rootDir, 'frontend', 'dist');
  if (!config.isVercel && fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        return next();
      }
      return res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Fallback 404 for unknown API routes
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Global error handler
  app.use((err, _req, res, _next) => {
    if (err && err.message === 'Origin not allowed by CORS') {
      return res.status(403).json({ error: 'Cross-origin request denied.' });
    }
    console.error('[Server] Unhandled error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}

async function startServer() {
  await initDatabase();
  const app = createApp();

  // Ensure exports/1.xlsx exists and reflects database on boot
  try {
    await syncExcelWorkbook();
  } catch (err) {
    console.warn('[Startup] Initial Excel sync deferred:', err.message);
  }
  startBackgroundSyncRetry();
  startDatabaseMaintenance();

  const server = app.listen(config.port, () => {
    console.log(`Nxgen Registration API listening on http://localhost:${config.port}`);
  });
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  return server;
}

if (require.main === module) {
  process.on('unhandledRejection', (reason) => {
    console.error('[Process] Unhandled promise rejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[Process] Uncaught exception:', err);
  });
  startServer();
}

module.exports = { createApp, startServer };
