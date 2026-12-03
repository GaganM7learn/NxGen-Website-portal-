const { createApp } = require('../backend/server');
const { syncExcelWorkbook } = require('../backend/services/excelService');

let cachedApp = null;
let initialSyncPromise = null;

module.exports = async (req, res) => {
  if (!cachedApp) {
    cachedApp = createApp();
    initialSyncPromise = syncExcelWorkbook().catch((err) => {
      console.warn('[Vercel] Initial Excel sync warning:', err.message);
    });
  }
  await initialSyncPromise;
  return cachedApp(req, res);
};
