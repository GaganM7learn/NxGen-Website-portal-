const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireAdminAuth } = require('../middleware/authMiddleware');
const { verifyCsrf } = require('../middleware/csrfMiddleware');
const {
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
} = require('../controllers/adminController');

const router = express.Router();

// Prevent browser/CDN caching of admin auth, session, and dashboard responses
router.use((req, res, next) => {
  if (req.path !== '/events') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});

// Rate limit per IP + host email so 30 hosts on shared Wi-Fi never lock each other out
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { ip: false },
  keyGenerator: (req) => {
    const email =
      typeof req.body?.email === 'string'
        ? req.body.email.trim().toLowerCase()
        : 'unknown';
    return `${req.ip}:${email}`;
  },
  message: {
    error: 'Too many failed login attempts for this account. Please try again in 15 minutes.',
  },
});

// Admin auth endpoints (CSRF verified on state-changing mutations)
router.post('/login', verifyCsrf, loginLimiter, loginAdmin);
router.post('/logout', verifyCsrf, requireAdminAuth, logoutAdmin);
router.get('/me', requireAdminAuth, getAdminProfile);

// Protected student data & stats
router.get('/students', requireAdminAuth, getStudentsAndStats);
router.get('/events', requireAdminAuth, streamAdminEvents);

// Protected Excel export & download
router.post('/excel/export', verifyCsrf, requireAdminAuth, exportExcelWorkbook);
router.get('/excel/download', requireAdminAuth, downloadRegistrationFile);

// Protected QR code management
router.get('/qr', requireAdminAuth, getQrCode);
router.post('/qr/regenerate', verifyCsrf, requireAdminAuth, regenerateQrCode);
router.get('/qr/download', requireAdminAuth, downloadQrCodePng);

// Protected Host Camera QR Scan & Accept/Reject endpoints
router.post('/scan/verify', verifyCsrf, requireAdminAuth, verifyScannedStudentQr);
router.post('/scan/accept', verifyCsrf, requireAdminAuth, acceptScannedStudent);
router.post('/scan/reject', verifyCsrf, requireAdminAuth, rejectScannedStudent);

module.exports = router;
