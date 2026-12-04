const { VALID_SECTIONS, VALID_BRANCHES } = require('../config/constants');
const {
  createPendingRegistration,
  getPendingRegistrationStatus,
} = require('../database/database');
const { generateStudentPassQr } = require('../services/qrService');

function sanitizeText(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ');
}

function validateRegistrationPayload(body) {
  const errors = {};
  const fullName = sanitizeText(body?.fullName);
  const rawRoll = sanitizeText(body?.rollNumber);
  const rollNumber = rawRoll.toUpperCase();
  const email = sanitizeText(body?.email).toLowerCase();
  const section = sanitizeText(body?.section).toUpperCase();
  const branch = sanitizeText(body?.branch);

  if (!fullName) {
    errors.fullName = 'Full Name is required.';
  } else if (fullName.length < 2 || fullName.length > 120) {
    errors.fullName = 'Full Name must be between 2 and 120 characters.';
  } else if (!/\p{L}/u.test(fullName) || /[<>]/.test(fullName)) {
    errors.fullName = 'Please enter a valid Full Name.';
  }

  if (!rollNumber) {
    errors.rollNumber = 'Roll Number is required.';
  } else if (!/^[A-Z0-9][A-Z0-9\-_/]{0,39}$/.test(rollNumber)) {
    errors.rollNumber =
      'Roll Number must be 1-40 characters using letters, numbers, hyphens, underscores, or slashes.';
  }

  if (!email) {
    errors.email = 'Email Address is required.';
  } else if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    errors.email = 'Please enter a valid Email Address.';
  }

  if (!section) {
    errors.section = 'Section selection is required.';
  } else if (!VALID_SECTIONS.includes(section)) {
    errors.section = 'Please select a valid Section (A-J or OTHER).';
  }

  if (!branch) {
    errors.branch = 'Branch selection is required.';
  } else if (!VALID_BRANCHES.includes(branch)) {
    errors.branch = 'Please select a valid Branch.';
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
    data: { fullName, rollNumber, email, section, branch },
  };
}

async function registerStudent(req, res) {
  try {
    const validation = validateRegistrationPayload(req.body);
    if (!validation.isValid) {
      const firstError = Object.values(validation.errors)[0];
      return res.status(400).json({
        error: firstError,
        errors: validation.errors,
      });
    }

    const { fullName, rollNumber, email, section, branch } = validation.data;

    const pending = await createPendingRegistration({
      fullName,
      rollNumber,
      email,
      section,
      branch,
    });

    const { payload: qrPayload, dataUrl: qrDataUrl } =
      await generateStudentPassQr(pending.pass_token);

    return res.status(201).json({
      status: 'pending',
      title: 'QR Pass Generated!',
      message:
        'Present this QR code to the host camera to accept and save your registration.',
      passToken: pending.pass_token,
      qrDataUrl,
      qrPayload,
      registration: {
        fullName: pending.full_name,
        rollNumber: pending.roll_number,
        email: pending.email,
        section: pending.section,
        branch: pending.branch,
        submittedAt: pending.created_at,
      },
    });
  } catch (err) {
    console.error('[Registration] Unexpected error:', err);
    return res.status(500).json({
      error: 'Unable to generate your registration QR pass right now. Please try again.',
    });
  }
}

async function getPassStatus(req, res) {
  try {
    const { passToken } = req.params;
    if (!passToken || !/^[a-f0-9]{48}$/i.test(passToken)) {
      return res.status(400).json({ error: 'Invalid registration pass token.' });
    }

    const statusInfo = await getPendingRegistrationStatus(passToken);
    if (!statusInfo) {
      return res.status(404).json({ error: 'Registration pass not found.' });
    }

    return res.status(200).json(statusInfo);
  } catch (err) {
    console.error('[PassStatus] Error:', err);
    return res.status(500).json({ error: 'Unable to check pass status right now.' });
  }
}

module.exports = {
  registerStudent,
  getPassStatus,
  validateRegistrationPayload,
};
