const express = require('express');
const rateLimit = require('express-rate-limit');
const {
  registerStudent,
  getPassStatus,
} = require('../controllers/registrationController');

const router = express.Router();

// High-capacity rate limit supporting 1,000+ concurrent campus Wi-Fi users behind shared NAT
const registrationLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 2500,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many registration attempts from this network. Please wait a moment and try again.',
  },
});

const statusLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 15000,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Status polling rate exceeded. Please wait a few seconds.',
  },
});

router.post('/', registrationLimiter, registerStudent);
router.get('/status/:passToken', statusLimiter, getPassStatus);

module.exports = router;
