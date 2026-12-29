require('dotenv').config();

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const QRCode = require('qrcode');

const { db, getSetting, setSetting, logAudit } = require('./db');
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

// Seed default owner UPI settings from .env if not already in DB
if (!getSetting('owner_upi_id')) {
  setSetting('owner_upi_id', process.env.OWNER_UPI_ID || 'mamathadhatri@ybl');
}
if (!getSetting('owner_name')) {
  setSetting('owner_name', process.env.OWNER_NAME || 'Malgudi Events');
}

// Private uploads directory (NOT inside public/)
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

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

// Multer memory storage for magic-byte inspection before writing to disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max
});

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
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
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000); // 15-minute payment window

    db.prepare(`
      INSERT INTO bookings (
        id, booker_name, booker_email, booker_phone, guest_names,
        items_json, total_guests, total_amount, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PAYMENT_INITIATED', ?, ?)
    `).run(
      bookingId,
      cleanName,
      cleanEmail,
      cleanPhone,
      cleanGuests,
      JSON.stringify(normalizedItems),
      totalGuests,
      totalAmount,
      expiresAt.toISOString(),
      now.toISOString()
    );

    const ownerUpiId = getSetting('owner_upi_id', process.env.OWNER_UPI_ID || 'mamathadhatri@ybl');
    const ownerName = getSetting('owner_name', process.env.OWNER_NAME || 'Malgudi Events');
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

    logAudit({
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
  (req, res) => {
    try {
      const { bookingId } = req.params;
      const { paymentToken, utrNumber } = req.body || {};

      const tokenData = verifyToken(paymentToken);
      if (!tokenData || tokenData.bookingId !== bookingId || tokenData.purpose !== 'submit_payment_proof') {
        return res.status(403).json({ error: 'Invalid or expired payment session. Please initialize a new booking.' });
      }

      const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
      if (!booking) {
        return res.status(404).json({ error: 'Booking not found.' });
      }
      if (booking.status !== 'PAYMENT_INITIATED') {
        return res.status(409).json({ error: `Payment proof already submitted (Current status: ${booking.status}).` });
      }
      if (new Date() > new Date(booking.expires_at)) {
        db.prepare("UPDATE bookings SET status = 'EXPIRED' WHERE id = ?").run(bookingId);
        return res.status(410).json({ error: 'Payment window expired (15 mins). Please start a new booking.' });
      }

      const cleanUtr = String(utrNumber || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{10,24}$/.test(cleanUtr)) {
        return res.status(400).json({
          error: 'Please enter a valid 12-digit UPI UTR / Transaction Reference Number (10-24 alphanumeric characters).',
        });
      }

      // Prevent UTR replay across bookings
      const existingUtr = db
        .prepare('SELECT id FROM bookings WHERE utr_number = ? AND id != ?')
        .get(cleanUtr, bookingId);
      if (existingUtr) {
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

      const safeFilename = `${bookingId}-${crypto.randomBytes(6).toString('hex')}.${detected.ext}`;
      const destPath = path.join(uploadsDir, safeFilename);
      fs.writeFileSync(destPath, req.file.buffer);

      const submittedAt = new Date().toISOString();
      db.prepare(`
        UPDATE bookings
        SET status = 'PENDING_VERIFICATION',
            utr_number = ?,
            screenshot_filename = ?,
            screenshot_mime = ?,
            payment_submitted_at = ?
        WHERE id = ?
      `).run(cleanUtr, safeFilename, detected.mime, submittedAt, bookingId);

      logAudit({
        bookingId,
        action: 'PROOF_SUBMITTED',
        actor: booking.booker_phone,
        details: `UTR: ${cleanUtr}, Screenshot: ${safeFilename}`,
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

// Public booking status & soft-copy ticket endpoint (requires bookingId + last 4 digits or full phone for privacy)
app.get('/api/bookings/:bookingId/status', async (req, res) => {
  try {
    const bookingId = String(req.params.bookingId || '').trim().toUpperCase();
    const phone = String(req.query.phone || '').replace(/\D/g, '');

    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking ID not found.' });
    }

    // Require matching phone number to view full ticket details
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

    // Only issue soft-copy ticket QR & signature if Owner has APPROVED the payment!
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

app.post('/api/admin/login', adminLoginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  const expectedUser = process.env.ADMIN_USERNAME || 'owner';
  const expectedPass = process.env.ADMIN_PASSWORD || 'Malgudi@2027';

  if (!safeEqual(String(username || ''), expectedUser) || !safeEqual(String(password || ''), expectedPass)) {
    logAudit({
      action: 'ADMIN_LOGIN_FAILED',
      actor: String(username || 'unknown'),
      ipAddress: getClientIp(req),
    });
    return res.status(401).json({ error: 'Invalid owner credentials.' });
  }

  const sessionToken = signToken({
    role: 'owner',
    username: expectedUser,
    exp: Date.now() + 8 * 60 * 60 * 1000, // 8 hours
  });

  res.cookie('malgudi_admin_session', sessionToken, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000,
  });

  logAudit({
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

app.get('/api/admin/dashboard', requireAdmin, (req, res) => {
  const statusFilter = req.query.status;
  let rows;
  if (statusFilter && statusFilter !== 'ALL') {
    rows = db
      .prepare('SELECT * FROM bookings WHERE status = ? ORDER BY created_at DESC')
      .all(statusFilter);
  } else {
    rows = db.prepare('SELECT * FROM bookings ORDER BY created_at DESC').all();
  }

  const stats = db
    .prepare(`
      SELECT
        COUNT(*) AS totalBookings,
        SUM(CASE WHEN status = 'PENDING_VERIFICATION' THEN 1 ELSE 0 END) AS pendingCount,
        SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approvedCount,
        SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejectedCount,
        COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN total_amount ELSE 0 END), 0) AS verifiedRevenue,
        COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN total_guests ELSE 0 END), 0) AS confirmedGuests
      FROM bookings
    `)
    .get();

  res.json({
    stats,
    settings: {
      ownerUpiId: getSetting('owner_upi_id'),
      ownerName: getSetting('owner_name'),
      smtpConfigured: isSmtpConfigured(),
    },
    bookings: rows.map((r) => ({
      ...r,
      items: JSON.parse(r.items_json),
      checkedIn: Boolean(r.checked_in),
    })),
  });
});

// Serve uploaded payment screenshot ONLY to authenticated Owner
app.get('/api/admin/bookings/:bookingId/screenshot', requireAdmin, (req, res) => {
  const booking = db
    .prepare('SELECT screenshot_filename, screenshot_mime FROM bookings WHERE id = ?')
    .get(req.params.bookingId);

  if (!booking || !booking.screenshot_filename) {
    return res.status(404).json({ error: 'Screenshot not found.' });
  }

  const safeName = path.basename(booking.screenshot_filename);
  const filePath = path.join(uploadsDir, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Screenshot file missing on disk.' });
  }

  res.setHeader('Content-Type', booking.screenshot_mime || 'image/png');
  res.setHeader('Cache-Control', 'no-store');
  fs.createReadStream(filePath).pipe(res);
});

// Owner approves payment -> generates signed ticket & sends soft-copy email
app.post('/api/admin/bookings/:bookingId/approve', requireAdmin, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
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

    db.prepare(`
      UPDATE bookings
      SET status = 'APPROVED',
          verified_at = ?,
          verified_by = ?,
          ticket_signature = ?,
          rejection_reason = NULL
      WHERE id = ?
    `).run(verifiedAt, req.adminUser, ticketSignature, bookingId);

    const updatedBooking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    const origin = `${req.protocol}://${req.get('host')}`;
    const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(bookingId)}&phone=${encodeURIComponent(booking.booker_phone)}`;

    let emailResult = { sent: false };
    try {
      emailResult = await sendTicketEmail(updatedBooking, ticketUrl);
    } catch (mailErr) {
      console.error('Email dispatch warning:', mailErr.message);
      emailResult = { sent: false, reason: mailErr.message };
    }

    logAudit({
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
app.post('/api/admin/bookings/:bookingId/reject', requireAdmin, (req, res) => {
  const { bookingId } = req.params;
  const reason = String(req.body?.reason || 'UPI payment not received / UTR mismatch').trim().slice(0, 240);

  const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
  if (!booking) {
    return res.status(404).json({ error: 'Booking not found.' });
  }
  if (booking.status !== 'PENDING_VERIFICATION') {
    return res.status(409).json({
      error: `Only PENDING_VERIFICATION bookings can be rejected (current: ${booking.status}).`,
    });
  }

  db.prepare(`
    UPDATE bookings
    SET status = 'REJECTED',
        verified_at = ?,
        verified_by = ?,
        rejection_reason = ?
    WHERE id = ?
  `).run(new Date().toISOString(), req.adminUser, reason, bookingId);

  logAudit({
    bookingId,
    action: 'PAYMENT_REJECTED',
    actor: req.adminUser,
    details: reason,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, bookingId, status: 'REJECTED', reason });
});

// Update Owner UPI ID & Name
app.post('/api/admin/settings', requireAdmin, (req, res) => {
  const { ownerUpiId, ownerName } = req.body || {};
  const cleanUpi = String(ownerUpiId || '').trim();
  const cleanName = String(ownerName || '').trim();

  if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(cleanUpi)) {
    return res.status(400).json({ error: 'Please enter a valid UPI ID (e.g. name@okaxis).' });
  }
  if (cleanName.length < 2 || cleanName.length > 60) {
    return res.status(400).json({ error: 'Please enter a valid payee name.' });
  }

  setSetting('owner_upi_id', cleanUpi);
  setSetting('owner_name', cleanName);

  logAudit({
    action: 'SETTINGS_UPDATED',
    actor: req.adminUser,
    details: `UPI: ${cleanUpi}, Name: ${cleanName}`,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, ownerUpiId: cleanUpi, ownerName: cleanName });
});

// Gate Entry QR Verification & Check-in
app.post('/api/admin/verify-ticket', requireAdmin, (req, res) => {
  const { bookingId, signature, markCheckedIn } = req.body || {};
  const cleanId = String(bookingId || '').trim().toUpperCase();

  const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(cleanId);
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
    db.prepare('UPDATE bookings SET checked_in = 1, checked_in_at = ? WHERE id = ?').run(now, booking.id);
    logAudit({
      bookingId: booking.id,
      action: 'GATE_CHECKED_IN',
      actor: req.adminUser,
      ipAddress: getClientIp(req),
    });
    booking.checked_in = 1;
    booking.checked_in_at = now;
  }

  res.json({
    valid: true,
    bookingId: booking.id,
    bookerName: booking.booker_name,
    bookerPhone: booking.booker_phone,
    totalGuests: booking.total_guests,
    items: JSON.parse(booking.items_json),
    checkedIn: Boolean(booking.checked_in),
    checkedInAt: booking.checked_in_at,
  });
});

app.listen(PORT, () => {
  console.log(`🎉 Malgudi Events NY2027 Server running at http://localhost:${PORT}`);
});
