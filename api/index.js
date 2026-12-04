const { createApp } = require('../backend/server');
const { initDatabase } = require('../backend/database/database');
const { syncExcelWorkbook } = require('../backend/services/excelService');

let cachedApp = null;
let readyPromise = null;

module.exports = async (req, res) => {
  if (!cachedApp) {
    cachedApp = createApp();
    readyPromise = initDatabase()
      .then(() =>
        syncExcelWorkbook().catch((err) => {
          console.warn('[Vercel] Initial Excel sync warning:', err.message);
        })
      )
      .catch((err) => {
        readyPromise = null;
        throw err;
      });
  }
  await readyPromise;
  return cachedApp(req, res);
};
