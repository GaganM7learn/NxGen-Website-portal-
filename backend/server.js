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

function createApp() {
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

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (config.corsOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Origin not allowed by CORS'));
      },
      credentials: true,
      exposedHeaders: ['Content-Disposition', 'X-Excel-Sync-Count'],
    })
  );

  app.use(express.json({ limit: '64kb' }));
  app.use(cookieParser());

  // Health & CSRF endpoints
  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'nxgen-registration-api' });
  });

  app.get('/api/csrf-token', (req, res) => {
    const csrfToken = issueCsrfToken(req, res);
    res.status(200).json({ csrfToken });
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
