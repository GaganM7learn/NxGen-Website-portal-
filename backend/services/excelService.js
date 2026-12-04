const fs = require('fs');
const path = require('path');
const writeXlsxFile = require('write-excel-file/node');
const config = require('../config/env');
const { EXCEL_WORKSHEET_NAME, EXCEL_COLUMNS } = require('../config/constants');
const { getAllStudentsForExport } = require('../database/database');

let activeSyncPromise = null;
let queuedSyncPromise = null;
let syncState = {
  lastSyncedAt: null,
  pendingSync: false,
  lastError: null,
  recordCount: 0,
  filePath: config.excelExportPath,
  storageMode: config.storageMode,
  ephemeralStorage: config.isEphemeralServerless,
  blobUrl: null,
};

function formatRegistrationDate(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const sec = String(date.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
}

function buildWorkbookSpec(students) {
  const rawRows = students.map((student) => [
    Number(student.serial_number),
    student.full_name,
    student.roll_number,
    student.email || '',
    student.section,
    student.branch,
    student.accepted_by || '',
    formatRegistrationDate(student.registered_at),
  ]);

  const headerRow = EXCEL_COLUMNS.map((header, colIdx) => ({
    value: header,
    type: String,
    fontWeight: 'bold',
    fontSize: 11,
    textColor: '#F0FDF4',
    backgroundColor: '#064E3B',
    borderColor: '#10B981',
    borderStyle: 'thin',
    bottomBorderStyle: 'medium',
    height: 28,
    align: colIdx === 0 || colIdx === 4 ? 'center' : 'left',
    alignVertical: 'center',
  }));

  const dataRows = rawRows.map((rowVals, rowIdx) => {
    const isAlt = rowIdx % 2 === 1;
    const bg = isAlt ? '#ECFDF5' : '#FFFFFF';
    return rowVals.map((val, colIdx) => ({
      value: val,
      type: colIdx === 0 ? Number : String,
      fontSize: 10.5,
      textColor: '#0F172A',
      backgroundColor: bg,
      borderColor: '#D1FAE5',
      borderStyle: 'thin',
      height: 22,
      align: colIdx === 0 || colIdx === 4 ? 'center' : 'left',
      alignVertical: 'center',
    }));
  });

  const minWidths = [8, 24, 15, 26, 11, 14, 22, 23];
  const columns = EXCEL_COLUMNS.map((header, idx) => {
    let maxLen = header.length + 4;
    for (const r of rawRows) {
      const valLen = String(r[idx] ?? '').length;
      if (valLen + 4 > maxLen) {
        maxLen = valLen + 4;
      }
    }
    return { width: Math.min(50, Math.max(minWidths[idx] || 14, maxLen)) };
  });

  return {
    sheetData: [headerRow, ...dataRows],
    sheetOptions: {
      sheet: EXCEL_WORKSHEET_NAME,
      columns,
      stickyRowsCount: 1,
    },
    globalOptions: {
      fontFamily: 'Calibri',
      fontSize: 10.5,
    },
    recordCount: students.length,
  };
}

async function generateWorkbookBuffer(students) {
  const { sheetData, sheetOptions, globalOptions } = buildWorkbookSpec(students);
  return writeXlsxFile(sheetData, sheetOptions, globalOptions).toBuffer();
}

async function uploadWorkbookToBlobIfConfigured(buffer) {
  if (!config.blobToken) return null;
  try {
    const res = await fetch('https://blob.vercel-storage.com/1.xlsx', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${config.blobToken}`,
        'x-content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'x-add-random-suffix': '0',
        'x-allow-overwrite': '1',
      },
      body: buffer,
    });
    if (res.ok) {
      const json = await res.json();
      return json?.url || null;
    }
  } catch (err) {
    console.warn('[VercelBlob] Optional 1.xlsx upload skipped:', err.message);
  }
  return null;
}

async function writeWorkbookSafely(targetPath = config.excelExportPath) {
  const students = await getAllStudentsForExport();
  const buffer = await generateWorkbookBuffer(students);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const tempPath = path.join(dir, `.1.${process.pid}.${Date.now()}.tmp.xlsx`);
  try {
    fs.writeFileSync(tempPath, buffer);
    if (fs.existsSync(targetPath)) {
      try {
        fs.renameSync(tempPath, targetPath);
      } catch (_) {
        fs.copyFileSync(tempPath, targetPath);
        fs.unlinkSync(tempPath);
      }
    } else {
      fs.renameSync(tempPath, targetPath);
    }

    const blobUrl = await uploadWorkbookToBlobIfConfigured(buffer);

    syncState = {
      lastSyncedAt: new Date().toISOString(),
      pendingSync: false,
      lastError: null,
      recordCount: students.length,
      filePath: targetPath,
      storageMode: config.storageMode,
      ephemeralStorage: config.isEphemeralServerless,
      blobUrl: blobUrl || syncState.blobUrl,
    };
    return syncState;
  } catch (err) {
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch (_) {
        // ignore cleanup error
      }
    }
    syncState = {
      ...syncState,
      pendingSync: true,
      lastError:
        err.code === 'EBUSY' || err.code === 'EPERM'
          ? 'Excel workbook is temporarily locked (e.g. open in another program). Database record is safe and sync will retry automatically.'
          : err.message,
      recordCount: students.length,
      filePath: targetPath,
      storageMode: config.storageMode,
      ephemeralStorage: config.isEphemeralServerless,
    };
    throw err;
  }
}

function syncExcelWorkbook() {
  if (!activeSyncPromise) {
    activeSyncPromise = writeWorkbookSafely(config.excelExportPath).finally(() => {
      activeSyncPromise = null;
    });
    return activeSyncPromise;
  }

  if (!queuedSyncPromise) {
    queuedSyncPromise = activeSyncPromise
      .catch(() => {})
      .then(() => {
        queuedSyncPromise = null;
        return syncExcelWorkbook();
      });
  }

  return queuedSyncPromise;
}

async function getWorkbookBuffer() {
  const students = await getAllStudentsForExport();
  return generateWorkbookBuffer(students);
}

function getExcelSyncStatus() {
  return {
    ...syncState,
    storageMode: config.storageMode,
    ephemeralStorage: config.isEphemeralServerless,
  };
}

function startBackgroundSyncRetry() {
  const timer = setInterval(() => {
    if (syncState.pendingSync) {
      syncExcelWorkbook().catch(() => {});
    }
  }, 15000);
  timer.unref();
  return timer;
}

module.exports = {
  syncExcelWorkbook,
  getWorkbookBuffer,
  getExcelSyncStatus,
  startBackgroundSyncRetry,
  formatRegistrationDate,
};
