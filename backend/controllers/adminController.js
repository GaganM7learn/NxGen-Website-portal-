const bcrypt = require('bcryptjs');
const {
  findAdminByEmail,
  createSession,
  deleteSession,
  getDashboardStats,
  queryStudents,
  purgeExpiredSessions,
  findPendingRegistrationByToken,
  acceptPendingRegistration,
  rejectPendingRegistration,
  getPendingCount,
} = require('../database/database');
const {
  SESSION_COOKIE_NAME,
  getSessionCookieOptions,
  getClearSessionCookieOptions,
} = require('../middleware/authMiddleware');
const { rotateCsrfToken } = require('../middleware/csrfMiddleware');
const {
  syncExcelWorkbook,
  getWorkbookBuffer,
  getExcelSyncStatus,
} = require('../services/excelService');
const {
  generateQrPayload,
  generateQrPngBuffer,
  parseAndVerifyStudentPassQr,
} = require('../services/qrService');
const eventBus = require('../services/eventBus');

// Precomputed dummy bcrypt hash for constant-time comparison when email is unknown
const DUMMY_BCRYPT_HASH =
  '$2b$12$C6UzMDM.H6dfI/f/IKxGhu6U3N04LQv2g7u7l8xW8mN6jH9dE5rKe';

async function loginAdmin(req, res) {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(400).json({
        error: 'Both email and password are required.',
      });
    }

    const admin = await findAdminByEmail(email);
    const hashToCompare = admin ? admin.password_hash : DUMMY_BCRYPT_HASH;
    const isPasswordValid = await bcrypt.compare(password, hashToCompare);

    if (!admin || !isPasswordValid) {
      return res.status(401).json({
        error: 'Invalid email or password.',
      });
    }

    await purgeExpiredSessions();
    const session = await createSession({
      adminId: admin.id,
      email: admin.email,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') || '',
    });

    res.cookie(SESSION_COOKIE_NAME, session.rawToken, getSessionCookieOptions(req));
    const csrfToken = rotateCsrfToken(req, res);

    return res.status(200).json({
      authenticated: true,
      admin: { email: admin.email },
      csrfToken,
    });
  } catch (err) {
    console.error('[AdminAuth] Login error:', err);
    return res.status(500).json({
      error: 'Authentication failed due to a server error.',
    });
  }
}

async function logoutAdmin(req, res) {
  try {
    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    await deleteSession(rawToken);
    res.clearCookie(SESSION_COOKIE_NAME, getClearSessionCookieOptions(req));
    const csrfToken = rotateCsrfToken(req, res);
    return res.status(200).json({
      authenticated: false,
      message: 'Logged out successfully.',
      csrfToken,
    });
  } catch (err) {
    console.error('[AdminAuth] Logout error:', err);
    return res.status(500).json({ error: 'Unable to log out cleanly.' });
  }
}

function getAdminProfile(req, res) {
  return res.status(200).json({
    authenticated: true,
    admin: {
      email: req.admin.email,
    },
  });
}

async function getStudentsAndStats(req, res) {
  try {
    const {
      search = '',
      branch = 'ALL',
      section = 'ALL',
      sortBy = 'serial_number',
      sortOrder = 'desc',
      page = '1',
      limit = '10',
    } = req.query;

    const [stats, result, pendingCount] = await Promise.all([
      getDashboardStats(),
      queryStudents({
        search,
        branch,
        section,
        sortBy,
        sortOrder,
        page,
        limit,
      }),
      getPendingCount(),
    ]);

    return res.status(200).json({
      stats,
      pendingCount,
      students: result.students,
      pagination: result.pagination,
      excelSync: getExcelSyncStatus(),
    });
  } catch (err) {
    console.error('[AdminStudents] Query error:', err);
    return res.status(500).json({ error: 'Failed to load student records.' });
  }
}

async function exportExcelWorkbook(req, res) {
  try {
    let syncStatus = getExcelSyncStatus();
    try {
      syncStatus = await syncExcelWorkbook();
    } catch (syncErr) {
      console.warn('[ExcelExport] Disk sync warning, streaming buffer:', syncErr.message);
    }

    const buffer = await getWorkbookBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename="1.xlsx"');
    res.setHeader('X-Excel-Sync-Count', String(syncStatus.recordCount || 0));
    return res.status(200).send(Buffer.from(buffer));
  } catch (err) {
    console.error('[ExcelExport] Error generating Excel export:', err);
    return res.status(500).json({ error: 'Failed to export Excel workbook.' });
  }
}

async function downloadRegistrationFile(req, res) {
  try {
    try {
      await syncExcelWorkbook();
    } catch (syncErr) {
      console.warn('[ExcelDownload] Disk sync warning, streaming buffer:', syncErr.message);
    }

    const buffer = await getWorkbookBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename="1.xlsx"');
    return res.status(200).send(Buffer.from(buffer));
  } catch (err) {
    console.error('[ExcelDownload] Error:', err);
    return res.status(500).json({ error: 'Failed to download 1.xlsx.' });
  }
}

async function getQrCode(req, res) {
  try {
    const payload = await generateQrPayload();
    return res.status(200).json(payload);
  } catch (err) {
    console.error('[QRCode] Fetch error:', err);
    return res.status(500).json({ error: 'Failed to generate QR code.' });
  }
}

async function regenerateQrCode(req, res) {
  try {
    const customUrl = req.body?.url;
    const payload = await generateQrPayload(customUrl);
    return res.status(200).json(payload);
  } catch (err) {
    return res.status(400).json({
      error: err.message || 'Invalid URL provided for QR code generation.',
    });
  }
}

async function downloadQrCodePng(req, res) {
  try {
    const { buffer } = await generateQrPngBuffer();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="nxgen-registration-qr.png"'
    );
    return res.status(200).send(buffer);
  } catch (err) {
    console.error('[QRCode] Download PNG error:', err);
    return res.status(500).json({ error: 'Failed to generate QR code PNG.' });
  }
}

function streamAdminEvents(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const onRegistered = (payload) => {
    res.write(`event: student_registered\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  eventBus.on('student:registered', onRegistered);

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    eventBus.off('student:registered', onRegistered);
  });
}

async function verifyScannedStudentQr(req, res) {
  try {
    const rawQr = req.body?.qrData;
    const passToken = parseAndVerifyStudentPassQr(rawQr);
    const pending = await findPendingRegistrationByToken(passToken);

    if (!pending) {
      return res.status(404).json({
        error: 'Student QR pass not found on server.',
      });
    }

    const isExpired = pending.status === 'pending' && pending.expires_at <= Date.now();

    return res.status(200).json({
      passToken: pending.pass_token,
      status: isExpired ? 'expired' : pending.status,
      isExpired,
      alreadyRegistered: false,
      acceptedBy: pending.accepted_by || '',
      student: {
        fullName: pending.full_name,
        rollNumber: pending.roll_number,
        email: pending.email || '',
        section: pending.section,
        branch: pending.branch,
        submittedAt: pending.created_at,
      },
    });
  } catch (err) {
    return res.status(400).json({
      error: err.message || 'Unrecognized QR code.',
    });
  }
}

async function acceptScannedStudent(req, res) {
  try {
    const passToken = typeof req.body?.passToken === 'string' ? req.body.passToken.trim() : '';
    if (!passToken || !/^[a-f0-9]{48}$/i.test(passToken)) {
      return res.status(400).json({ error: 'Valid student pass token is required.' });
    }

    const created = await acceptPendingRegistration(passToken, req.admin.email);

    let excelSync = getExcelSyncStatus();
    try {
      excelSync = await syncExcelWorkbook();
    } catch (excelErr) {
      console.warn('[ExcelSync] Deferred sync after accept:', excelErr.message);
    }

    eventBus.emit('student:registered', {
      serialNumber: created.serial_number,
      branch: created.branch,
      acceptedBy: created.accepted_by,
      registeredAt: created.registered_at,
    });

    return res.status(201).json({
      message: 'Student registration accepted and saved!',
      student: created,
      excelSync,
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      error: err.message || 'Unable to accept and save student registration.',
    });
  }
}

async function rejectScannedStudent(req, res) {
  try {
    const passToken = typeof req.body?.passToken === 'string' ? req.body.passToken.trim() : '';
    if (!passToken || !/^[a-f0-9]{48}$/i.test(passToken)) {
      return res.status(400).json({ error: 'Valid student pass token is required.' });
    }

    const result = await rejectPendingRegistration(passToken, req.admin.email);
    return res.status(200).json({
      message: 'Student submission declined.',
      ...result,
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      error: err.message || 'Unable to decline student submission.',
    });
  }
}

module.exports = {
  loginAdmin,
  logoutAdmin,
  getAdminProfile,
  getStudentsAndStats,
  exportExcelWorkbook,
  downloadRegistrationFile,
  getQrCode,
  regenerateQrCode,
  downloadQrCodePng,
  streamAdminEvents,
  verifyScannedStudentQr,
  acceptScannedStudent,
  rejectScannedStudent,
};
