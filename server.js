require('dotenv').config();

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const QRCode = require('qrcode');

const {
  getSetting,
  setSetting,
  createBooking,
  getBooking,
  updateBooking,
  findBookingIdByUtr,
  listBookings,
  getStats,
  logAudit,
} = require('./db');
const {
  safeEqual,
  signToken,
  verifyToken,
  signTicket,
  verifyTicketSignature,
  detectImageMagicBytes,
  parseCookies,
} = require('./security');
const { isSmtpConfigured, sendTicketEmail } = require('./mailer');

const app = express();
const PORT = Number(process.env.PORT || 3000);

// Required behind Vercel / reverse proxies for express-rate-limit & req.protocol
app.set('trust proxy', 1);

// Authoritative server-side ticket catalog (matches event posters)
const TICKET_TIERS = {
  stag: {
    id: 'stag',
    name: 'Stag Entry',
    subtitle: 'Single Person Entry • Food & DJ Access',
    price: 1499,
    guestsPerUnit: 1,
    badge: 'POPULAR',
  },
  couple: {
    id: 'couple',
    name: 'Couple Pass',
    subtitle: 'Entry For Two • Games, Live Show & Dinner',
    price: 2499,
    guestsPerUnit: 2,
    badge: 'BEST VALUE',
  },
  vip_couple: {
    id: 'vip_couple',
    name: 'VIP Couple Pass',
    subtitle: 'Priority Zone For Two • Premium Hospitality',
    price: 3499,
    guestsPerUnit: 2,
    badge: 'VIP',
  },
  kids: {
    id: 'kids',
    name: 'Kids Entry',
    subtitle: 'Children Entry • Games & Entertainment',
    price: 599,
    guestsPerUnit: 1,
    badge: 'KIDS',
  },
  group5: {
    id: 'group5',
    name: 'Group of 5 Pass',
    subtitle: 'Squad Entry For Five • Celebration Bundle',
    price: 6499,
    guestsPerUnit: 5,
    badge: 'SQUAD',
  },
};

// Security headers
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
      },
    },
  })
);

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiters
const bookingInitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many booking attempts. Please wait a few minutes and try again.' },
});

const proofSubmitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many upload attempts. Please wait a few minutes.' },
});

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Locked for 15 minutes.' },
});

// Multer memory storage for magic-byte inspection
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024 }, // 3 MB max for serverless payload safety
});

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';
}

function generateBookingId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) {
    suffix += chars[bytes[i] % chars.length];
  }
  return `ME27-${suffix}`;
}

function buildUpiUri(upiId, ownerName, amount, bookingId) {
  const params = new URLSearchParams({
    pa: upiId,
    pn: ownerName,
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tr: bookingId,
    tn: `MalgudiNY2027 ${bookingId}`,
  });
  return `upi://pay?${params.toString()}`;
}

function requireAdmin(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.malgudi_admin_session;
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'owner') {
    return res.status(401).json({ error: 'Unauthorized. Please log in as Event Owner.' });
  }
  req.adminUser = payload.username;
  next();
}

// ---------- PUBLIC ENDPOINTS ----------

app.get('/api/event-info', (req, res) => {
  res.json({
    eventName: 'Malgudi Events — New Year Celebration 2027',
    venue: 'Hidden Leaf, Shivamogga, Karnataka',
    dateLabel: 'December 31, 2026 • 7:00 PM Onwards',
    helplines: ['77958 03100', '82771 65771'],
    instagram: '@malgudievents_official',
    tiers: Object.values(TICKET_TIERS),
  });
});

// Generate scannable QR code for the Event Booking Poster
app.get('/api/poster-qr', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    const targetUrl =
      rawUrl && /^https?:\/\/.+/i.test(rawUrl)
        ? rawUrl
        : `${req.protocol}://${req.get('host')}/`;

    const qrDataUrl = await QRCode.toDataURL(targetUrl, {
      width: 420,
      margin: 2,
      color: { dark: '#1a070b', light: '#ffffff' },
    });
    res.json({ url: targetUrl, qrDataUrl });
  } catch (err) {
    console.error('Error generating poster QR:', err);
    res.status(500).json({ error: 'Could not generate poster QR code.' });
  }
});

// Step 1: Initialize booking & lock exact UPI payment amount
app.post('/api/bookings/init', bookingInitLimiter, async (req, res) => {
  try {
    const { bookerName, bookerEmail, bookerPhone, guestNames, items } = req.body || {};

    const cleanName = String(bookerName || '').trim();
    const cleanEmail = String(bookerEmail || '').trim().toLowerCase();
    const cleanPhone = String(bookerPhone || '').replace(/\D/g, '');
    const cleanGuests = String(guestNames || '').trim().slice(0, 300);

    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: 'Please enter a valid full name (2-80 characters).' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Please select at least one ticket.' });
    }

    let totalAmount = 0;
    let totalGuests = 0;
    const normalizedItems = [];

    for (const rawItem of items) {
      const tier = TICKET_TIERS[rawItem?.tierId];
      const qty = Number(rawItem?.qty);
      if (!tier || !Number.isInteger(qty) || qty < 1 || qty > 20) {
        return res.status(400).json({ error: 'Invalid ticket selection or quantity (1-20).' });
      }
      totalAmount += tier.price * qty;
      totalGuests += tier.guestsPerUnit * qty;
      normalizedItems.push({
        tierId: tier.id,
        name: tier.name,
        unitPrice: tier.price,
        qty,
        guestsPerUnit: tier.guestsPerUnit,
      });
    }

    const bookingId = generateBookingId();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);

    await createBooking({
      id: bookingId,
      booker_name: cleanName,
      booker_email: cleanEmail,
      booker_phone: cleanPhone,
      guest_names: cleanGuests,
      items_json: JSON.stringify(normalizedItems),
      total_guests: totalGuests,
      total_amount: totalAmount,
      status: 'PAYMENT_INITIATED',
      utr_number: null,
      screenshot_base64: null,
      screenshot_mime: null,
      payment_submitted_at: null,
      verified_at: null,
      verified_by: null,
      rejection_reason: null,
      ticket_signature: null,
      checked_in: 0,
      checked_in_at: null,
      expires_at: expiresAt.toISOString(),
      created_at: now.toISOString(),
    });

    const ownerUpiId = await getSetting('owner_upi_id', process.env.OWNER_UPI_ID || 'mamathadhatri@ybl');
    const ownerName = await getSetting('owner_name', process.env.OWNER_NAME || 'Malgudi Events');
    const upiUri = buildUpiUri(ownerUpiId, ownerName, totalAmount, bookingId);
    const upiQrDataUrl = await QRCode.toDataURL(upiUri, {
      width: 280,
      margin: 2,
      color: { dark: '#1a0a0e', light: '#ffffff' },
    });

    const paymentToken = signToken({
      bookingId,
      purpose: 'submit_payment_proof',
      exp: expiresAt.getTime(),
    });

    await logAudit({
      bookingId,
      action: 'PAYMENT_INITIALIZED',
      actor: cleanPhone,
      details: `Amount ₹${totalAmount} for ${totalGuests} guest(s)`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({
      bookingId,
      status: 'PAYMENT_INITIATED',
      totalAmount,
      totalGuests,
      items: normalizedItems,
      expiresAt: expiresAt.toISOString(),
      paymentToken,
      upi: {
        upiId: ownerUpiId,
        ownerName,
        upiUri,
        qrDataUrl: upiQrDataUrl,
      },
    });
  } catch (err) {
    console.error('Error initializing booking:', err);
    res.status(500).json({ error: 'Could not initialize booking. Please try again.' });
  }
});

// Step 2: Submit UTR + Payment Screenshot (moves to PENDING_VERIFICATION)
app.post(
  '/api/bookings/:bookingId/submit-proof',
  proofSubmitLimiter,
  upload.single('screenshot'),
  async (req, res) => {
    try {
      const { bookingId } = req.params;
      const { paymentToken, utrNumber } = req.body || {};

      const tokenData = verifyToken(paymentToken);
      if (!tokenData || tokenData.bookingId !== bookingId || tokenData.purpose !== 'submit_payment_proof') {
        return res.status(403).json({ error: 'Invalid or expired payment session. Please initialize a new booking.' });
      }

      const booking = await getBooking(bookingId);
      if (!booking) {
        return res.status(404).json({ error: 'Booking not found.' });
      }
      if (booking.status !== 'PAYMENT_INITIATED') {
        return res.status(409).json({ error: `Payment proof already submitted (Current status: ${booking.status}).` });
      }
      if (new Date() > new Date(booking.expires_at)) {
        await updateBooking(bookingId, { status: 'EXPIRED' });
        return res.status(410).json({ error: 'Payment window expired (15 mins). Please start a new booking.' });
      }

      const cleanUtr = String(utrNumber || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{10,24}$/.test(cleanUtr)) {
        return res.status(400).json({
          error: 'Please enter a valid 12-digit UPI UTR / Transaction Reference Number (10-24 alphanumeric characters).',
        });
      }

      const existingUtrBookingId = await findBookingIdByUtr(cleanUtr);
      if (existingUtrBookingId && existingUtrBookingId !== bookingId) {
        return res.status(409).json({
          error: 'This UTR / Transaction Reference has already been used for another booking.',
        });
      }

      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ error: 'Payment screenshot is required.' });
      }

      const detected = detectImageMagicBytes(req.file.buffer);
      if (!detected) {
        return res.status(400).json({
          error: 'Invalid image file. Only genuine PNG, JPEG, or WebP screenshots are accepted.',
        });
      }

      const submittedAt = new Date().toISOString();
      await updateBooking(bookingId, {
        status: 'PENDING_VERIFICATION',
        utr_number: cleanUtr,
        screenshot_base64: req.file.buffer.toString('base64'),
        screenshot_mime: detected.mime,
        payment_submitted_at: submittedAt,
      });

      await logAudit({
        bookingId,
        action: 'PROOF_SUBMITTED',
        actor: booking.booker_phone,
        details: `UTR: ${cleanUtr}`,
        ipAddress: getClientIp(req),
      });

      res.json({
        bookingId,
        status: 'PENDING_VERIFICATION',
        message:
          'Payment proof received! Our team is verifying the credit in the owner UPI account. Your soft-copy ticket will unlock automatically once verified.',
      });
    } catch (err) {
      console.error('Error submitting payment proof:', err);
      res.status(500).json({ error: 'Failed to submit payment proof.' });
    }
  }
);

// Public booking status & soft-copy ticket endpoint
app.get('/api/bookings/:bookingId/status', async (req, res) => {
  try {
    const bookingId = String(req.params.bookingId || '').trim().toUpperCase();
    const phone = String(req.query.phone || '').replace(/\D/g, '');

    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking ID not found.' });
    }

    if (!phone || phone !== booking.booker_phone) {
      return res.status(403).json({
        error: 'Please provide the registered 10-digit mobile number to view this booking.',
      });
    }

    const response = {
      bookingId: booking.id,
      bookerName: booking.booker_name,
      bookerEmail: booking.booker_email,
      bookerPhone: booking.booker_phone,
      guestNames: booking.guest_names,
      items: JSON.parse(booking.items_json),
      totalGuests: booking.total_guests,
      totalAmount: booking.total_amount,
      status: booking.status,
      utrNumber: booking.utr_number,
      paymentSubmittedAt: booking.payment_submitted_at,
      verifiedAt: booking.verified_at,
      rejectionReason: booking.rejection_reason,
      checkedIn: Boolean(booking.checked_in),
      createdAt: booking.created_at,
    };

    if (booking.status === 'APPROVED' && booking.ticket_signature) {
      const qrPayload = JSON.stringify({
        id: booking.id,
        sig: booking.ticket_signature,
      });
      response.ticketQrDataUrl = await QRCode.toDataURL(qrPayload, {
        width: 260,
        margin: 2,
        color: { dark: '#1a0a0e', light: '#ffffff' },
      });
      response.ticketSignature = booking.ticket_signature;
    }

    res.json(response);
  } catch (err) {
    console.error('Error fetching booking status:', err);
    res.status(500).json({ error: 'Could not retrieve booking status.' });
  }
});

// ---------- OWNER / ADMIN ENDPOINTS ----------

app.post('/api/admin/login', adminLoginLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  const expectedUser = process.env.ADMIN_USERNAME || 'owner';
  const expectedPass = process.env.ADMIN_PASSWORD || 'Malgudi@2027';

  if (!safeEqual(String(username || ''), expectedUser) || !safeEqual(String(password || ''), expectedPass)) {
    await logAudit({
      action: 'ADMIN_LOGIN_FAILED',
      actor: String(username || 'unknown'),
      ipAddress: getClientIp(req),
    });
    return res.status(401).json({ error: 'Invalid owner credentials.' });
  }

  const sessionToken = signToken({
    role: 'owner',
    username: expectedUser,
    exp: Date.now() + 8 * 60 * 60 * 1000,
  });

  res.cookie('malgudi_admin_session', sessionToken, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
    maxAge: 8 * 60 * 60 * 1000,
  });

  await logAudit({
    action: 'ADMIN_LOGIN_SUCCESS',
    actor: expectedUser,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, username: expectedUser });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie('malgudi_admin_session');
  res.json({ ok: true });
});

app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  const statusFilter = req.query.status || 'ALL';
  const rows = await listBookings(statusFilter);
  const stats = await getStats();

  res.json({
    stats,
    settings: {
      ownerUpiId: await getSetting('owner_upi_id', process.env.OWNER_UPI_ID || 'mamathadhatri@ybl'),
      ownerName: await getSetting('owner_name', process.env.OWNER_NAME || 'Malgudi Events'),
      smtpConfigured: isSmtpConfigured(),
    },
    bookings: rows.map((r) => ({
      ...r,
      screenshot_base64: undefined, // keep dashboard payload light
      hasScreenshot: Boolean(r.screenshot_base64),
      items: JSON.parse(r.items_json),
      checkedIn: Boolean(r.checked_in),
    })),
  });
});

// Serve uploaded payment screenshot ONLY to authenticated Owner
app.get('/api/admin/bookings/:bookingId/screenshot', requireAdmin, async (req, res) => {
  const booking = await getBooking(req.params.bookingId);
  if (!booking || !booking.screenshot_base64) {
    return res.status(404).json({ error: 'Screenshot not found.' });
  }

  const buf = Buffer.from(booking.screenshot_base64, 'base64');
  res.setHeader('Content-Type', booking.screenshot_mime || 'image/png');
  res.setHeader('Cache-Control', 'no-store');
  res.send(buf);
});

// Owner approves payment -> generates signed ticket & sends soft-copy email
app.post('/api/admin/bookings/:bookingId/approve', requireAdmin, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (booking.status !== 'PENDING_VERIFICATION') {
      return res.status(409).json({
        error: `Only PENDING_VERIFICATION bookings can be approved (current: ${booking.status}).`,
      });
    }

    const ticketSignature = signTicket(booking.id, booking.booker_phone, booking.total_amount);
    const verifiedAt = new Date().toISOString();

    const updatedBooking = await updateBooking(bookingId, {
      status: 'APPROVED',
      verified_at: verifiedAt,
      verified_by: req.adminUser,
      ticket_signature: ticketSignature,
      rejection_reason: null,
    });

    const origin = `${req.protocol}://${req.get('host')}`;
    const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(bookingId)}&phone=${encodeURIComponent(booking.booker_phone)}`;

    let emailResult = { sent: false };
    try {
      emailResult = await sendTicketEmail(updatedBooking, ticketUrl);
    } catch (mailErr) {
      console.error('Email dispatch warning:', mailErr.message);
      emailResult = { sent: false, reason: mailErr.message };
    }

    await logAudit({
      bookingId,
      action: 'PAYMENT_APPROVED_TICKET_ISSUED',
      actor: req.adminUser,
      details: `Email sent: ${emailResult.sent}`,
      ipAddress: getClientIp(req),
    });

    res.json({
      ok: true,
      bookingId,
      status: 'APPROVED',
      emailResult,
      ticketUrl,
    });
  } catch (err) {
    console.error('Error approving booking:', err);
    res.status(500).json({ error: 'Failed to approve booking.' });
  }
});

// Owner rejects payment
app.post('/api/admin/bookings/:bookingId/reject', requireAdmin, async (req, res) => {
  const { bookingId } = req.params;
  const reason = String(req.body?.reason || 'UPI payment not received / UTR mismatch').trim().slice(0, 240);

  const booking = await getBooking(bookingId);
  if (!booking) {
    return res.status(404).json({ error: 'Booking not found.' });
  }
  if (booking.status !== 'PENDING_VERIFICATION') {
    return res.status(409).json({
      error: `Only PENDING_VERIFICATION bookings can be rejected (current: ${booking.status}).`,
    });
  }

  await updateBooking(bookingId, {
    status: 'REJECTED',
    verified_at: new Date().toISOString(),
    verified_by: req.adminUser,
    rejection_reason: reason,
  });

  await logAudit({
    bookingId,
    action: 'PAYMENT_REJECTED',
    actor: req.adminUser,
    details: reason,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, bookingId, status: 'REJECTED', reason });
});

// Update Owner UPI ID & Name
app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  const { ownerUpiId, ownerName } = req.body || {};
  const cleanUpi = String(ownerUpiId || '').trim();
  const cleanName = String(ownerName || '').trim();

  if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(cleanUpi)) {
    return res.status(400).json({ error: 'Please enter a valid UPI ID (e.g. name@okaxis).' });
  }
  if (cleanName.length < 2 || cleanName.length > 60) {
    return res.status(400).json({ error: 'Please enter a valid payee name.' });
  }

  await setSetting('owner_upi_id', cleanUpi);
  await setSetting('owner_name', cleanName);

  await logAudit({
    action: 'SETTINGS_UPDATED',
    actor: req.adminUser,
    details: `UPI: ${cleanUpi}, Name: ${cleanName}`,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, ownerUpiId: cleanUpi, ownerName: cleanName });
});

// Gate Entry QR Verification & Check-in
app.post('/api/admin/verify-ticket', requireAdmin, async (req, res) => {
  const { bookingId, signature, markCheckedIn } = req.body || {};
  const cleanId = String(bookingId || '').trim().toUpperCase();

  const booking = await getBooking(cleanId);
  if (!booking) {
    return res.status(404).json({ valid: false, error: 'Ticket ID not found.' });
  }
  if (booking.status !== 'APPROVED') {
    return res.status(400).json({
      valid: false,
      error: `Ticket is NOT approved (Status: ${booking.status}).`,
    });
  }

  if (signature && !verifyTicketSignature(booking.id, booking.booker_phone, booking.total_amount, signature)) {
    return res.status(403).json({ valid: false, error: 'Invalid cryptographic ticket signature! Possible forgery.' });
  }

  let checkedIn = Boolean(booking.checked_in);
  let checkedInAt = booking.checked_in_at;

  if (markCheckedIn) {
    if (booking.checked_in) {
      return res.status(409).json({
        valid: false,
        alreadyCheckedIn: true,
        checkedInAt: booking.checked_in_at,
        error: `Ticket already checked in at ${booking.checked_in_at}.`,
      });
    }
    const now = new Date().toISOString();
    await updateBooking(booking.id, { checked_in: 1, checked_in_at: now });
    await logAudit({
      bookingId: booking.id,
      action: 'GATE_CHECKED_IN',
      actor: req.adminUser,
      ipAddress: getClientIp(req),
    });
    checkedIn = true;
    checkedInAt = now;
  }

  res.json({
    valid: true,
    bookingId: booking.id,
    bookerName: booking.booker_name,
    bookerPhone: booking.booker_phone,
    totalGuests: booking.total_guests,
    items: JSON.parse(booking.items_json),
    checkedIn,
    checkedInAt,
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🎉 Malgudi Events NY2027 Server running at http://localhost:${PORT}`);
  });
}

module.exports = app;
