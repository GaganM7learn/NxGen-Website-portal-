const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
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

async function buildWorkbook(students) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Nxgen Student Registration System';
  workbook.created = new Date();
  workbook.modified = new Date();

  const worksheet = workbook.addWorksheet(EXCEL_WORKSHEET_NAME, {
    views: [{ state: 'frozen', ySplit: 1 }],
    properties: { defaultRowHeight: 22 },
  });

  const rows = students.map((student) => [
    student.serial_number,
    student.full_name,
    student.roll_number,
    student.email || '',
    student.section,
    student.branch,
    student.accepted_by || '',
    formatRegistrationDate(student.registered_at),
  ]);

  if (rows.length > 0) {
    worksheet.addTable({
      name: 'StudentRegistrationsTable',
      ref: 'A1',
      headerRow: true,
      totalsRow: false,
      style: {
        theme: 'TableStyleMedium7',
        showRowStripes: true,
      },
      columns: EXCEL_COLUMNS.map((header) => ({
        name: header,
        filterButton: true,
      })),
      rows,
    });
  } else {
    worksheet.addRow(EXCEL_COLUMNS);
  }

  // Style header row prominently with Cyber-Emerald palette
  const headerRow = worksheet.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.font = {
      name: 'Calibri',
      size: 11,
      bold: true,
      color: { argb: 'FFF0FDF4' },
    };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF064E3B' },
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: cell.col === 1 || cell.col === 5 ? 'center' : 'left',
    };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF10B981' } },
      bottom: { style: 'medium', color: { argb: 'FF10B981' } },
      left: { style: 'thin', color: { argb: 'FF065F46' } },
      right: { style: 'thin', color: { argb: 'FF065F46' } },
    };
  });

  // Style data rows for clean readability
  for (let rowIdx = 2; rowIdx <= rows.length + 1; rowIdx += 1) {
    const row = worksheet.getRow(rowIdx);
    row.height = 22;
    const isEven = rowIdx % 2 === 0;
    row.eachCell((cell) => {
      cell.font = {
        name: 'Calibri',
        size: 10.5,
        color: { argb: 'FF0F172A' },
      };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: isEven ? 'FFFFFFFF' : 'FFECFDF5' },
      };
      cell.alignment = {
        vertical: 'middle',
        horizontal: cell.col === 1 || cell.col === 5 ? 'center' : 'left',
      };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFD1FAE5' } },
        bottom: { style: 'thin', color: { argb: 'FFD1FAE5' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
    });
  }

  // Compute readable column widths
  const minWidths = [8, 24, 15, 26, 11, 14, 22, 23];
  EXCEL_COLUMNS.forEach((header, idx) => {
    let maxLen = header.length + 4;
    for (const r of rows) {
      const valLen = String(r[idx] ?? '').length;
      if (valLen + 4 > maxLen) {
        maxLen = valLen + 4;
      }
    }
    worksheet.getColumn(idx + 1).width = Math.min(50, Math.max(minWidths[idx] || 14, maxLen));
  });

  return workbook;
}

async function uploadWorkbookToBlobIfConfigured(workbook) {
  if (!config.blobToken) return null;
  try {
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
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
  const workbook = await buildWorkbook(students);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const tempPath = path.join(dir, `.1.${process.pid}.${Date.now()}.tmp.xlsx`);
  try {
    await workbook.xlsx.writeFile(tempPath);
    if (fs.existsSync(targetPath)) {
      try {
        fs.renameSync(tempPath, targetPath);
      } catch (renameErr) {
        fs.copyFileSync(tempPath, targetPath);
        fs.unlinkSync(tempPath);
      }
    } else {
      fs.renameSync(tempPath, targetPath);
    }

    const blobUrl = await uploadWorkbookToBlobIfConfigured(workbook);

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
  const workbook = await buildWorkbook(students);
  return workbook.xlsx.writeBuffer();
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
