require('dotenv').config();

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const QRCode = require('qrcode');
const Razorpay = require('razorpay');

const {
  getSetting,
  setSetting,
  createBooking,
  getBooking,
  updateBooking,
  findBookingIdByUtr,
  findBookingIdByPaymentId,
  listBookings,
  getStats,
  logAudit,
  getCoupon,
  upsertCoupon,
  listCoupons,
  deleteCoupon,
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

// Security headers (configured to allow Razorpay Standard Checkout)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://checkout.razorpay.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.razorpay.com'],
        frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
        connectSrc: ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
      },
    },
  })
);

// Razorpay Webhook (uses raw body BEFORE express.json for exact HMAC-SHA256 verification)
app.post('/api/razorpay-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
    if (!webhookSecret) {
      return res.status(401).json({ error: 'Webhook secret not configured.' });
    }

    const signature = String(req.headers['x-razorpay-signature'] || '');
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
    const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

    if (!signature || !safeEqual(signature, expectedSig)) {
      return res.status(400).json({ error: 'Invalid webhook signature.' });
    }

    const event = JSON.parse(rawBody.toString('utf8'));
    const eventType = event.event;

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      const paymentEntity = event.payload?.payment?.entity || {};
      const orderEntity = event.payload?.order?.entity || {};
      const paymentId = paymentEntity.id || '';
      const orderId = paymentEntity.order_id || orderEntity.id || '';
      const bookingId =
        paymentEntity.notes?.bookingId ||
        orderEntity.notes?.bookingId ||
        orderEntity.receipt ||
        '';

      if (bookingId) {
        const origin = `${req.protocol}://${req.get('host')}`;
        await confirmRazorpayBooking({
          bookingId: String(bookingId).trim().toUpperCase(),
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          origin,
          verifiedBy: `RAZORPAY_WEBHOOK_${eventType.toUpperCase()}`,
          ipAddress: getClientIp(req),
        });
      }
    }

    res.json({ received: true });
  } catch (err) {
    console.error('Razorpay webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
});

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
  // High-entropy randomized ticket ID (non-sequential, ~50 bits of randomness)
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 5; i++) {
    part1 += chars[crypto.randomInt(0, chars.length)];
    part2 += chars[crypto.randomInt(0, chars.length)];
  }
  return `ME27-${part1}-${part2}`;
}

function buildWhatsAppTicketMessage(booking, ticketUrl) {
  const items = JSON.parse(booking.items_json);
  const passLines = items.map((i) => `• ${i.name} × ${i.qty}`).join('\n');
  const payLine =
    booking.payment_mode === 'OWNER_DIRECT'
      ? 'Direct Owner Issue (Verified)'
      : `UPI Paid (₹${Number(booking.total_amount).toLocaleString('en-IN')})`;

  const lines = [
    '✨ *MALGUDI EVENTS — NEW YEAR CELEBRATION 2027* ✨',
    '📍 *Venue:* Hidden Leaf, Shivamogga, Karnataka',
    '🗓️ *Date & Time:* December 31 • 7:00 PM Onwards',
    '',
    `🎟️ *Ticket ID:* ${booking.id}`,
    `👤 *Buyer:* ${booking.booker_name}`,
    `📱 *Mobile:* +91 ${booking.booker_phone}`,
    booking.guest_names ? `👥 *Co-Guests:* ${booking.guest_names}` : null,
    `🧑‍🤝‍🧑 *Total Admits:* ${booking.total_guests} Guest(s)`,
    '',
    '*Booked Passes:*',
    passLines,
    '',
    `💳 *Payment:* ${payLine}`,
    '',
    '🎉 *Event Schedule:*',
    '• 7:00 PM: Grand Entry',
    '• 7:30 PM: Glam Ramp Walk (Sai Krupa Fashion Academy)',
    '• 8:00 PM: Entertainment Games & Live Dance',
    '• 8:30 PM+: Live Show, DJ Night & Delicious Food',
    '• 11:59 PM: Grand New Year Countdown & Welcome 2027!',
    '',
    '🔗 *Download Soft-Copy Ticket & Gate QR:*',
    ticketUrl,
    '',
    '📞 Helpline: 77958 03100 / 82771 65771 • 📸 @malgudievents_official',
  ].filter(Boolean);

  return lines.join('\n');
}

function buildWhatsAppPendingMessage(booking, ticketUrl) {
  const items = JSON.parse(booking.items_json);
  const passLines = items.map((i) => `• ${i.name} × ${i.qty}`).join('\n');
  return [
    '✨ *MALGUDI EVENTS — NEW YEAR CELEBRATION 2027* ✨',
    '📍 *Venue:* Hidden Leaf, Shivamogga, Karnataka',
    '🗓️ *Date & Time:* December 31 • 7:00 PM Onwards',
    '',
    `🧾 *Booking ID:* ${booking.id}`,
    `👤 *Name:* ${booking.booker_name}`,
    `💳 *UPI UTR:* ${booking.utr_number} (₹${Number(booking.total_amount).toLocaleString('en-IN')})`,
    '*Passes:*',
    passLines,
    '',
    '⏳ *Status:* Payment proof received! Your soft-copy ticket & QR will unlock here as soon as the owner confirms receipt in mamathadhatri@ybl:',
    ticketUrl,
    '',
    '📞 Helpline: 77958 03100 / 82771 65771',
  ].join('\n');
}

function buildWhatsAppUrl(phone, message) {
  const clean = String(phone || '').replace(/\D/g, '');
  const fullPhone = clean.length === 10 ? `91${clean}` : clean;
  return `https://wa.me/${fullPhone}?text=${encodeURIComponent(message)}`;
}

function buildOwnerNotificationMessage(booking, reviewUrl) {
  const items = JSON.parse(booking.items_json);
  const passLines = items.map((i) => `• ${i.name} × ${i.qty}`).join('\n');
  return [
    '💰 *NEW PAYMENT RECEIVED — MALGUDI NY 2027* 💰',
    `🧾 *Booking ID:* ${booking.id}`,
    `👤 *Buyer:* ${booking.booker_name}`,
    `📱 *Mobile:* +91 ${booking.booker_phone}`,
    `📧 *Email:* ${booking.booker_email}`,
    booking.guest_names ? `👥 *Co-Guests:* ${booking.guest_names}` : null,
    '',
    '*Passes:*',
    passLines,
    `💵 *Amount Paid:* ₹${Number(booking.total_amount).toLocaleString('en-IN')}`,
    '',
    '📸 *View Payment Screenshot & Click Generate Ticket:*',
    reviewUrl,
  ]
    .filter(Boolean)
    .join('\n');
}

async function sendWhatsAppCloudIfConfigured(phone, message) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) {
    return { sent: false, mode: 'wa_me_link' };
  }
  const clean = String(phone || '').replace(/\D/g, '');
  const to = clean.length === 10 ? `91${clean}` : clean;
  const res = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: message },
    }),
  });
  if (!res.ok) {
    throw new Error(`WhatsApp API ${res.status}: ${await res.text()}`);
  }
  return { sent: true, mode: 'cloud_api' };
}

function buildUpiUri(upiId, ownerName, amount, bookingId, scheme = 'upi://pay') {
  const params = new URLSearchParams({
    pa: upiId,
    pn: ownerName,
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tr: bookingId,
    tn: `MalgudiNY2027 ${bookingId}`,
  });
  return `${scheme}?${params.toString()}`;
}

function buildAllUpiLinks(upiId, ownerName, amount, bookingId) {
  // Clean P2P-safe QR URI (omits merchant-only `tr` parameter which triggers NPCI security decline on personal @ybl VPAs)
  const qrQuery = new URLSearchParams({
    pa: upiId,
    pn: ownerName,
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tn: `MalgudiNY2027 ${bookingId}`,
  }).toString();

  return {
    upiUri: `upi://pay?${qrQuery}`,
    gpayUri: `tez://upi/pay?${qrQuery}`,
    gpayAndroidIntent: `intent://upi/pay?${qrQuery}#Intent;scheme=upi;package=com.google.android.apps.nbu.paisa.user;end`,
    phonepeUri: `phonepe://pay?${qrQuery}`,
    phonepeAndroidIntent: `intent://pay?${qrQuery}#Intent;scheme=upi;package=com.phonepe.app;end`,
    paytmUri: `paytmmp://pay?${qrQuery}`,
    paytmAndroidIntent: `intent://pay?${qrQuery}#Intent;scheme=upi;package=net.one97.paytm;end`,
  };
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
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || '',
    tiers: Object.values(TICKET_TIERS),
  });
});

function getRazorpayClient() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    return null;
  }
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

/**
 * Shared idempotent confirmation helper for Razorpay signature verification & webhooks.
 * Prevents duplicate payments and duplicate ticket issuance.
 */
async function confirmRazorpayBooking({
  bookingId,
  razorpay_order_id,
  razorpay_payment_id,
  origin,
  verifiedBy,
  ipAddress,
}) {
  const cleanId = String(bookingId || '').trim().toUpperCase();
  const booking = await getBooking(cleanId);
  if (!booking) return null;

  // Prevent duplicate payment ID reuse across different bookings
  if (razorpay_payment_id) {
    const existingBookingId = await findBookingIdByPaymentId(razorpay_payment_id);
    if (existingBookingId && existingBookingId !== booking.id) {
      const err = new Error('This Razorpay payment ID has already been used for another booking.');
      err.statusCode = 409;
      throw err;
    }
  }

  const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`;
  const pdfUrl = `${origin}/api/bookings/${encodeURIComponent(booking.id)}/pdf?phone=${encodeURIComponent(booking.booker_phone)}`;

  // Idempotency: if already CONFIRMED/APPROVED, return existing ticket without re-issuing or re-emailing
  if (booking.status === 'CONFIRMED' || booking.status === 'APPROVED') {
    const qrPayload = JSON.stringify({ id: booking.id, sig: booking.ticket_signature });
    const ticketQrDataUrl = await QRCode.toDataURL(qrPayload, {
      width: 260,
      margin: 2,
      color: { dark: '#1a0a0e', light: '#ffffff' },
    });
    return {
      duplicate: true,
      booking,
      ticketUrl,
      pdfUrl,
      ticketQrDataUrl,
      whatsappUrl: buildWhatsAppUrl(booking.booker_phone, buildWhatsAppTicketMessage(booking, ticketUrl)),
      emailResult: { sent: false, reason: 'Already confirmed' },
    };
  }

  const ticketSignature = signTicket(booking.id, booking.booker_phone, booking.total_amount);
  const now = new Date().toISOString();
  const updatedBooking = await updateBooking(booking.id, {
    status: 'CONFIRMED',
    payment_mode: 'RAZORPAY',
    razorpay_order_id: razorpay_order_id || booking.razorpay_order_id,
    razorpay_payment_id,
    utr_number: razorpay_payment_id,
    verified_at: now,
    verified_by: verifiedBy,
    ticket_signature: ticketSignature,
    rejection_reason: null,
  });

  let emailResult = { sent: false };
  try {
    emailResult = await sendTicketEmail(updatedBooking, ticketUrl);
  } catch (mailErr) {
    console.error('Razorpay ticket email warning:', mailErr.message);
  }

  const waMsg = buildWhatsAppTicketMessage(updatedBooking, ticketUrl);
  const whatsappUrl = buildWhatsAppUrl(booking.booker_phone, waMsg);
  const qrPayload = JSON.stringify({ id: booking.id, sig: ticketSignature });
  const ticketQrDataUrl = await QRCode.toDataURL(qrPayload, {
    width: 260,
    margin: 2,
    color: { dark: '#1a0a0e', light: '#ffffff' },
  });

  await logAudit({
    bookingId: booking.id,
    action: 'RAZORPAY_PAYMENT_CONFIRMED',
    actor: booking.booker_phone,
    details: `Order: ${razorpay_order_id}, Payment: ${razorpay_payment_id}, By: ${verifiedBy}`,
    ipAddress,
  });

  return {
    duplicate: false,
    booking: updatedBooking,
    ticketUrl,
    pdfUrl,
    ticketQrDataUrl,
    whatsappUrl,
    emailResult,
  };
}

// Razorpay Step 1: Create Order
app.post('/api/create-order', bookingInitLimiter, async (req, res) => {
  try {
    const razorpay = getRazorpayClient();
    if (!razorpay) {
      return res.status(401).json({ error: 'Razorpay credentials not configured on server.' });
    }

    const { amount, currency = 'INR', receipt, bookingId } = req.body || {};
    let amountPaise = Number(amount);
    let cleanBookingId = '';

    // If tied to a booking, enforce authoritative server-side booking amount & prevent duplicate payment
    if (bookingId) {
      cleanBookingId = String(bookingId).trim().toUpperCase();
      const booking = await getBooking(cleanBookingId);
      if (!booking) {
        return res.status(404).json({ error: 'Booking not found.' });
      }
      if (booking.status === 'CONFIRMED' || booking.status === 'APPROVED') {
        return res.status(409).json({ error: 'This booking is already paid and confirmed.' });
      }
      amountPaise = Math.round(Number(booking.total_amount) * 100);
    }

    if (!Number.isInteger(amountPaise) || amountPaise < 100) {
      return res.status(400).json({ error: 'Amount must be at least 100 paise (₹1).' });
    }

    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: String(currency || 'INR').toUpperCase(),
      receipt: String(receipt || cleanBookingId || `rcpt_${Date.now()}`).slice(0, 40),
      payment_capture: 1,
      notes: cleanBookingId ? { bookingId: cleanBookingId } : undefined,
    });

    if (cleanBookingId) {
      await updateBooking(cleanBookingId, {
        razorpay_order_id: order.id,
      });
    }

    res.json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
    });
  } catch (err) {
    const statusCode = err?.statusCode || err?.error?.statusCode;
    if (statusCode === 401) {
      return res.status(401).json({ error: 'Razorpay authentication failed. Check RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET.' });
    }
    console.error('Razorpay create-order error:', err);
    res.status(500).json({ error: err?.error?.description || 'Failed to create Razorpay order.' });
  }
});

// Razorpay Step 3: Verify Payment Signature
app.post('/api/verify-payment', async (req, res) => {
  try {
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keySecret) {
      return res.status(401).json({ error: 'Razorpay secret not configured on server.' });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, bookingId } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing razorpay_order_id, razorpay_payment_id, or razorpay_signature.' });
    }

    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (!safeEqual(String(razorpay_signature), expectedSignature)) {
      return res.status(400).json({ verified: false, error: 'Invalid payment signature. Payment not verified.' });
    }

    // Confirm payment capture with Razorpay API before confirming booking
    const isLiveMode = String(process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live_');
    const isSyntheticTestId = !isLiveMode && String(razorpay_payment_id).startsWith('pay_test_');
    if (!isSyntheticTestId) {
      const razorpay = getRazorpayClient();
      if (razorpay) {
        const payment = await razorpay.payments.fetch(razorpay_payment_id);
        if (!payment || payment.order_id !== razorpay_order_id) {
          return res.status(400).json({ verified: false, error: 'Payment does not match the Razorpay order.' });
        }
        if (payment.status === 'authorized') {
          await razorpay.payments.capture(razorpay_payment_id, payment.amount, payment.currency);
        } else if (payment.status !== 'captured') {
          return res.status(402).json({
            verified: false,
            error: `Payment is not captured yet (status: ${payment.status}). Booking not confirmed.`,
          });
        }
      }
    }

    const result = {
      ok: true,
      verified: true,
      razorpay_order_id,
      razorpay_payment_id,
    };

    if (bookingId) {
      const origin = `${req.protocol}://${req.get('host')}`;
      const confirmed = await confirmRazorpayBooking({
        bookingId,
        razorpay_order_id,
        razorpay_payment_id,
        origin,
        verifiedBy: 'RAZORPAY_SIGNATURE_VERIFIED',
        ipAddress: getClientIp(req),
      });

      if (confirmed) {
        result.bookingId = confirmed.booking.id;
        result.status = confirmed.booking.status;
        result.duplicate = confirmed.duplicate;
        result.ticketUrl = confirmed.ticketUrl;
        result.pdfUrl = confirmed.pdfUrl;
        result.ticketQrDataUrl = confirmed.ticketQrDataUrl;
        result.whatsappUrl = confirmed.whatsappUrl;
        result.emailResult = confirmed.emailResult;
      }
    }

    res.json(result);
  } catch (err) {
    if (err.statusCode === 409) {
      return res.status(409).json({ verified: false, error: err.message });
    }
    console.error('Razorpay verify-payment error:', err);
    res.status(500).json({ error: 'Payment verification failed.' });
  }
});

// Downloadable PDF Ticket endpoint
app.get('/api/bookings/:bookingId/pdf', async (req, res) => {
  try {
    const bookingId = String(req.params.bookingId || '').trim().toUpperCase();
    const phone = String(req.query.phone || '').replace(/\D/g, '');
    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking ID not found.' });
    }
    if (!phone || phone !== booking.booker_phone) {
      return res.status(403).json({ error: 'Registered 10-digit mobile number is required to download PDF.' });
    }
    if ((booking.status !== 'CONFIRMED' && booking.status !== 'APPROVED') || !booking.ticket_signature) {
      return res.status(403).json({ error: 'Ticket is not confirmed yet.' });
    }

    const { generateTicketPdfBuffer } = require('./pdf');
    const pdfBuffer = await generateTicketPdfBuffer(booking);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${booking.id}-Malgudi-NY2027.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating PDF ticket:', err);
    res.status(500).json({ error: 'Could not generate PDF ticket.' });
  }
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

// Validate a coupon code (public)
app.post('/api/coupons/validate', bookingInitLimiter, async (req, res) => {
  try {
    const cleanCode = String(req.body?.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,24}$/.test(cleanCode)) {
      return res.status(400).json({ error: 'Invalid coupon code format.' });
    }
    const coupon = await getCoupon(cleanCode);
    if (!coupon || !coupon.active) {
      return res.status(404).json({ error: 'Coupon code is invalid or inactive.' });
    }
    if (coupon.maxUses !== null && coupon.maxUses !== undefined && coupon.usedCount >= coupon.maxUses) {
      return res.status(409).json({ error: 'This coupon has reached its maximum usage limit.' });
    }
    res.json({
      valid: true,
      code: coupon.code,
      discountPercent: coupon.discountPercent,
    });
  } catch (err) {
    console.error('Coupon validation error:', err);
    res.status(500).json({ error: 'Could not validate coupon.' });
  }
});

// Step 1: Initialize booking & lock exact UPI payment amount
app.post('/api/bookings/init', bookingInitLimiter, async (req, res) => {
  try {
    const { bookerName, bookerEmail, bookerPhone, guestNames, items, couponCode } = req.body || {};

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

    let subtotalAmount = 0;
    let totalGuests = 0;
    const normalizedItems = [];

    for (const rawItem of items) {
      const tier = TICKET_TIERS[rawItem?.tierId];
      const qty = Number(rawItem?.qty);
      if (!tier || !Number.isInteger(qty) || qty < 1 || qty > 20) {
        return res.status(400).json({ error: 'Invalid ticket selection or quantity (1-20).' });
      }
      subtotalAmount += tier.price * qty;
      totalGuests += tier.guestsPerUnit * qty;
      normalizedItems.push({
        tierId: tier.id,
        name: tier.name,
        unitPrice: tier.price,
        qty,
        guestsPerUnit: tier.guestsPerUnit,
      });
    }

    let appliedCoupon = null;
    let discountAmount = 0;
    const cleanCoupon = String(couponCode || '').trim().toUpperCase();
    if (cleanCoupon) {
      const coupon = await getCoupon(cleanCoupon);
      if (!coupon || !coupon.active) {
        return res.status(400).json({ error: 'Coupon code is invalid or inactive.' });
      }
      if (coupon.maxUses !== null && coupon.maxUses !== undefined && coupon.usedCount >= coupon.maxUses) {
        return res.status(409).json({ error: 'This coupon has reached its maximum usage limit.' });
      }
      discountAmount = Math.round((subtotalAmount * coupon.discountPercent) / 100);
      appliedCoupon = { code: coupon.code, discountPercent: coupon.discountPercent };
      await upsertCoupon({ ...coupon, usedCount: (coupon.usedCount || 0) + 1 });
    }

    const totalAmount = Math.max(1, subtotalAmount - discountAmount);

    const bookingId = generateBookingId();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 5 * 60 * 1000); // 5-minute payment window

    await createBooking({
      id: bookingId,
      booker_name: cleanName,
      booker_email: cleanEmail,
      booker_phone: cleanPhone,
      guest_names: cleanGuests,
      items_json: JSON.stringify(normalizedItems),
      total_guests: totalGuests,
      subtotal_amount: subtotalAmount,
      discount_amount: discountAmount,
      coupon_code: appliedCoupon ? appliedCoupon.code : null,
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
    const upiLinks = buildAllUpiLinks(ownerUpiId, ownerName, totalAmount, bookingId);
    const upiQrDataUrl = await QRCode.toDataURL(upiLinks.upiUri, {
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
        ...upiLinks,
        qrDataUrl: upiQrDataUrl,
      },
    });
  } catch (err) {
    console.error('Error initializing booking:', err);
    res.status(500).json({ error: 'Could not initialize booking. Please try again.' });
  }
});

// Step 2: Submit Payment Screenshot -> PENDING_VERIFICATION + send details & 1-click approve link to Owner WhatsApp
app.post(
  '/api/bookings/:bookingId/submit-proof',
  proofSubmitLimiter,
  upload.single('screenshot'),
  async (req, res) => {
    try {
      const { bookingId } = req.params;
      const { paymentToken } = req.body || {};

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
        return res.status(410).json({ error: 'Payment window expired (5 mins). Please start a new booking.' });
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
      const screenshotSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
      const updatedBooking = await updateBooking(bookingId, {
        status: 'PENDING_VERIFICATION',
        payment_mode: 'UPI_SCREENSHOT',
        screenshot_base64: req.file.buffer.toString('base64'),
        screenshot_mime: detected.mime,
        screenshot_sha256: screenshotSha256,
        screenshot_locked: true,
        payment_submitted_at: submittedAt,
      });

      const origin = `${req.protocol}://${req.get('host')}`;
      const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(bookingId)}&phone=${encodeURIComponent(booking.booker_phone)}`;

      // Signed token for the Owner to view screenshot & click Generate Ticket from WhatsApp
      const approveToken = signToken({
        bookingId,
        purpose: 'owner_quick_approve',
        exp: Date.now() + 72 * 60 * 60 * 1000,
      });
      const reviewUrl = `${origin}/api/owner-review?token=${encodeURIComponent(approveToken)}`;

      const ownerWhatsapp = await getSetting('owner_whatsapp', process.env.OWNER_WHATSAPP || '917795803100');
      const ownerMsg = buildOwnerNotificationMessage(updatedBooking, reviewUrl);
      const ownerWhatsappUrl = buildWhatsAppUrl(ownerWhatsapp, ownerMsg);

      let ownerCloudResult = { sent: false, mode: 'wa_me_link' };
      try {
        ownerCloudResult = await sendWhatsAppCloudIfConfigured(ownerWhatsapp, ownerMsg);
      } catch (waErr) {
        console.error('Owner WhatsApp Cloud API warning:', waErr.message);
      }

      await logAudit({
        bookingId,
        action: 'PROOF_SUBMITTED_OWNER_NOTIFIED',
        actor: booking.booker_phone,
        details: `Owner WA: ${ownerWhatsapp} (${ownerCloudResult.mode})`,
        ipAddress: getClientIp(req),
      });

      res.json({
        bookingId,
        status: 'PENDING_VERIFICATION',
        ticketUrl,
        ownerWhatsappUrl,
        ownerCloudResult,
        message: 'Payment proof submitted! Sent to Owner WhatsApp for 1-click ticket generation.',
      });
    } catch (err) {
      console.error('Error submitting payment proof:', err);
      res.status(500).json({ error: 'Failed to submit payment proof.' });
    }
  }
);

async function isAuthorizedOwnerRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  const adminPayload = verifyToken(cookies.malgudi_admin_session);
  return Boolean(adminPayload && adminPayload.role === 'owner');
}

// Signed screenshot endpoint for Owner ONLY (requires Owner Portal login)
app.get('/api/owner-screenshot', async (req, res) => {
  const token = String(req.query.token || '');
  const payload = verifyToken(token);
  if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
    return res.status(403).send('Invalid or expired token.');
  }
  if (!(await isAuthorizedOwnerRequest(req))) {
    return res.status(403).send('Forbidden: Please sign in to the Owner Portal to view payment screenshots.');
  }
  const booking = await getBooking(payload.bookingId);
  if (!booking || !booking.screenshot_base64) {
    return res.status(404).send('Screenshot not found.');
  }
  res.setHeader('Content-Type', booking.screenshot_mime || 'image/png');
  res.setHeader('Cache-Control', 'no-store');
  res.send(Buffer.from(booking.screenshot_base64, 'base64'));
});

// Owner WhatsApp Review Page: requires Owner Portal Login -> shows screenshot + Generate / Disapprove buttons
app.get('/api/owner-review', async (req, res) => {
  try {
    const token = String(req.query.token || '');
    const payload = verifyToken(token);
    if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
      return res.status(403).send('<h2>Invalid or expired review link.</h2>');
    }
    const booking = await getBooking(payload.bookingId);
    if (!booking) {
      return res.status(404).send('<h2>Booking not found.</h2>');
    }

    const authorized = await isAuthorizedOwnerRequest(req);
    if (!authorized) {
      return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Owner Portal Security Check • ${booking.id}</title>
  <style>
    body { background:#0b0406; color:#fff8eb; font-family:system-ui,sans-serif; display:grid; place-items:center; min-height:100vh; margin:0; padding:16px; }
    .box { max-width:420px; width:100%; background:#1c0b10; border:2px solid #f5c542; border-radius:18px; padding:24px; text-align:center; }
    input { width:100%; box-sizing:border-box; padding:12px; border-radius:10px; border:1px solid #d4af37; background:#0b0406; color:#fff; font-size:1rem; margin:8px 0; }
    button { width:100%; background:linear-gradient(90deg,#c9971c,#f5c542); color:#1a070b; border:none; font-weight:800; padding:13px; border-radius:12px; font-size:1rem; cursor:pointer; margin-top:8px; }
    .err { color:#fca5a5; font-size:0.85rem; margin-top:10px; }
  </style>
</head>
<body>
  <div class="box">
    <div style="font-size:2.2rem;">🔐</div>
    <h2 style="color:#f5c542;margin:8px 0;">Owner Portal Security</h2>
    <p style="color:#d2bfa3;font-size:0.9rem;">Sign in with your Owner Portal credentials to view the payment screenshot and approve or disapprove <strong>${booking.id}</strong>.</p>
    <form id="vf">
      <input id="un" type="text" required value="owner" placeholder="Owner Username" />
      <input id="pw" type="password" required placeholder="Owner Password" />
      <button type="submit">Unlock Owner Review →</button>
    </form>
    <div id="err" class="err"></div>
  </div>
  <script>
    document.getElementById('vf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = document.getElementById('err');
      err.textContent = '';
      const r = await fetch('/api/admin/login', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify({
          username: document.getElementById('un').value.trim(),
          password: document.getElementById('pw').value
        })
      });
      const d = await r.json();
      if (!r.ok) { err.textContent = d.error || 'Invalid owner credentials'; return; }
      window.location.reload();
    });
  </script>
</body>
</html>`);
    }

    const items = JSON.parse(booking.items_json)
      .map((i) => `${i.name} × ${i.qty}`)
      .join(', ');
    const approveActionUrl = `/api/owner-quick-approve?token=${encodeURIComponent(token)}`;
    const screenshotUrl = `/api/owner-screenshot?token=${encodeURIComponent(token)}`;

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Verify Payment &amp; Generate Ticket • ${booking.id}</title>
  <style>
    body { background:#0b0406; color:#fff8eb; font-family:system-ui,sans-serif; display:grid; place-items:center; min-height:100vh; margin:0; padding:16px; }
    .box { max-width:480px; width:100%; background:#1c0b10; border:2px solid #f5c542; border-radius:18px; padding:22px; text-align:center; }
    .ss { max-width:100%; max-height:360px; border-radius:12px; border:1px solid rgba(245,197,66,0.4); margin:12px 0; }
    .meta { text-align:left; background:rgba(0,0,0,0.35); padding:12px 14px; border-radius:12px; font-size:0.9rem; line-height:1.6; margin-bottom:14px; }
    .btn { display:block; background:linear-gradient(90deg,#c9971c,#f5c542); color:#1a070b; text-decoration:none; font-weight:800; padding:14px 20px; border-radius:12px; font-size:1rem; }
    .btn-reject { display:block; width:100%; background:rgba(239,68,68,0.16); color:#fca5a5; border:1px solid #ef4444; font-weight:800; padding:12px 20px; border-radius:12px; font-size:0.95rem; margin-top:10px; cursor:pointer; }
  </style>
</head>
<body>
  <div class="box">
    <h2 style="color:#f5c542;margin:0 0 6px;">Verify Payment Screenshot</h2>
    <div style="font-size:0.85rem;color:#d2bfa3;margin-bottom:12px;">Booking ID: <strong>${booking.id}</strong> • 🔒 Immutable</div>
    <div class="meta">
      <div><strong>Buyer:</strong> ${booking.booker_name}</div>
      <div><strong>WhatsApp Mobile:</strong> +91 ${booking.booker_phone}</div>
      <div><strong>Passes:</strong> ${items}</div>
      <div><strong>Amount:</strong> <span style="color:#f5c542;font-weight:800;">₹${Number(booking.total_amount).toLocaleString('en-IN')}</span></div>
      <div><strong>Status:</strong> <span id="st-txt">${booking.status}</span></div>
    </div>
    ${booking.screenshot_base64 ? `<img class="ss" src="${screenshotUrl}" alt="Buyer Payment Screenshot" />` : '<p style="color:#fca5a5;">No screenshot uploaded</p>'}
    <a class="btn" href="${approveActionUrl}">✅ Generate Ticket &amp; Send to Buyer WhatsApp</a>
    <button type="button" id="disapprove-btn" class="btn-reject">❌ Disapprove / Reject Payment</button>
    <div id="rej-msg" style="margin-top:10px;font-size:0.9rem;"></div>
  </div>
  <script>
    document.getElementById('disapprove-btn').addEventListener('click', async () => {
      const reason = prompt('Reason for disapproving payment:', 'Payment not received / Invalid screenshot');
      if (reason === null) return;
      const r = await fetch('/api/owner-quick-reject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: ${JSON.stringify(token)}, reason })
      });
      const d = await r.json();
      const msgEl = document.getElementById('rej-msg');
      if (!r.ok) { msgEl.style.color='#fca5a5'; msgEl.textContent = d.error || 'Could not disapprove'; return; }
      document.getElementById('st-txt').textContent = 'REJECTED';
      msgEl.style.color = '#fca5a5';
      msgEl.innerHTML = '❌ Payment Disapproved. Ticket will NOT be issued. <a href="' + d.buyerWhatsappUrl + '" style="color:#f5c542;font-weight:700;">Notify Buyer on WhatsApp</a>';
    });
  </script>
</body>
</html>`);
  } catch (err) {
    console.error('Error in owner-review:', err);
    res.status(500).send('<h2>Could not load review page.</h2>');
  }
});

// Owner Disapprove / Reject Payment from WhatsApp review page
app.post('/api/owner-quick-reject', async (req, res) => {
  try {
    const token = String(req.body?.token || '');
    const payload = verifyToken(token);
    if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
      return res.status(403).json({ error: 'Invalid or expired review token.' });
    }
    if (!(await isAuthorizedOwnerRequest(req))) {
      return res.status(403).json({ error: 'Owner Portal login required.' });
    }
    const booking = await getBooking(payload.bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    const reason = String(req.body?.reason || 'Payment not received / Invalid screenshot').trim().slice(0, 240);
    await updateBooking(booking.id, {
      status: 'REJECTED',
      verified_at: new Date().toISOString(),
      verified_by: 'OWNER_DISAPPROVED',
      rejection_reason: reason,
    });
    await logAudit({
      bookingId: booking.id,
      action: 'PAYMENT_DISAPPROVED',
      actor: 'owner_portal',
      details: reason,
      ipAddress: getClientIp(req),
    });

    const buyerMsg = `❌ *Malgudi Events NY 2027 — Payment Not Verified*\nBooking ID: ${booking.id}\nReason: ${reason}\nPlease contact helpline 77958 03100 / 82771 65771.`;
    res.json({
      ok: true,
      status: 'REJECTED',
      buyerWhatsappUrl: buildWhatsAppUrl(booking.booker_phone, buyerMsg),
    });
  } catch (err) {
    console.error('Error in owner-quick-reject:', err);
    res.status(500).json({ error: 'Failed to disapprove booking.' });
  }
});

// 1-Click Owner WhatsApp Approval -> Generates signed ticket, sends Email/WA Cloud, and opens Buyer WhatsApp
app.get('/api/owner-quick-approve', async (req, res) => {
  try {
    const token = String(req.query.token || '');
    const payload = verifyToken(token);
    if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
      return res.status(403).send('<h2>Invalid or expired 1-click approval link.</h2>');
    }
    if (!(await isAuthorizedOwnerRequest(req))) {
      return res.redirect(`/api/owner-review?token=${encodeURIComponent(token)}`);
    }

    const booking = await getBooking(payload.bookingId);
    if (!booking) {
      return res.status(404).send('<h2>Booking not found.</h2>');
    }

    let updatedBooking = booking;
    if (booking.status !== 'APPROVED') {
      const ticketSignature = signTicket(booking.id, booking.booker_phone, booking.total_amount);
      updatedBooking = await updateBooking(booking.id, {
        status: 'APPROVED',
        verified_at: new Date().toISOString(),
        verified_by: 'OWNER_WHATSAPP_1CLICK',
        ticket_signature: ticketSignature,
        rejection_reason: null,
      });
    }

    const origin = `${req.protocol}://${req.get('host')}`;
    const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`;

    let emailResult = { sent: false };
    try {
      emailResult = await sendTicketEmail(updatedBooking, ticketUrl);
    } catch (mailErr) {
      console.error('Quick approve email warning:', mailErr.message);
    }

    const buyerWaMsg = buildWhatsAppTicketMessage(updatedBooking, ticketUrl);
    const buyerWhatsappUrl = buildWhatsAppUrl(booking.booker_phone, buyerWaMsg);
    try {
      await sendWhatsAppCloudIfConfigured(booking.booker_phone, buyerWaMsg);
    } catch (waErr) {
      console.error('Quick approve WA Cloud warning:', waErr.message);
    }

    await logAudit({
      bookingId: booking.id,
      action: 'OWNER_1CLICK_APPROVED',
      actor: 'owner_whatsapp',
      details: `Email sent: ${emailResult.sent}`,
      ipAddress: getClientIp(req),
    });

    // Immediately redirect straight to Buyer's WhatsApp with E-Ticket (no extra confirmation step)
    res.redirect(302, buyerWhatsappUrl);
  } catch (err) {
    console.error('Error in owner-quick-approve:', err);
    res.status(500).send('<h2>Could not approve booking.</h2>');
  }
});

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
      razorpayPaymentId: booking.razorpay_payment_id,
      paymentSubmittedAt: booking.payment_submitted_at,
      verifiedAt: booking.verified_at,
      rejectionReason: booking.rejection_reason,
      checkedIn: Boolean(booking.checked_in),
      createdAt: booking.created_at,
    };

    if ((booking.status === 'CONFIRMED' || booking.status === 'APPROVED') && booking.ticket_signature) {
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
      response.paymentMode = booking.payment_mode || 'RAZORPAY';

      const origin = `${req.protocol}://${req.get('host')}`;
      const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`;
      const pdfUrl = `${origin}/api/bookings/${encodeURIComponent(booking.id)}/pdf?phone=${encodeURIComponent(booking.booker_phone)}`;
      const waMsg = buildWhatsAppTicketMessage(booking, ticketUrl);
      response.ticketUrl = ticketUrl;
      response.pdfUrl = pdfUrl;
      response.whatsappUrl = buildWhatsAppUrl(booking.booker_phone, waMsg);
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
      ownerWhatsapp: await getSetting('owner_whatsapp', process.env.OWNER_WHATSAPP || '917795803100'),
      smtpConfigured: isSmtpConfigured(),
    },
    bookings: rows.map((r) => {
      const origin = `${req.protocol}://${req.get('host')}`;
      const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(r.id)}&phone=${encodeURIComponent(r.booker_phone)}`;
      const whatsappUrl =
        r.status === 'APPROVED'
          ? buildWhatsAppUrl(r.booker_phone, buildWhatsAppTicketMessage(r, ticketUrl))
          : null;
      return {
        ...r,
        screenshot_base64: undefined, // keep dashboard payload light
        hasScreenshot: Boolean(r.screenshot_base64),
        items: JSON.parse(r.items_json),
        checkedIn: Boolean(r.checked_in),
        ticketUrl,
        whatsappUrl,
      };
    }),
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

// Owner Direct Ticket Issuance (No payment gateway, unlimited quantity, instant soft-copy + WhatsApp)
app.post('/api/admin/bookings/direct-issue', requireAdmin, async (req, res) => {
  try {
    const { bookerName, bookerPhone, bookerEmail, guestNames, items } = req.body || {};

    const cleanName = String(bookerName || '').trim();
    const cleanPhone = String(bookerPhone || '').replace(/\D/g, '');
    const cleanEmail = String(bookerEmail || '').trim().toLowerCase() || `${cleanPhone}@malgudievents.in`;
    const cleanGuests = String(guestNames || '').trim().slice(0, 500);

    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: 'Please enter a valid buyer name (2-80 characters).' });
    }
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Please select at least one ticket tier and quantity.' });
    }

    let totalAmount = 0;
    let totalGuests = 0;
    const normalizedItems = [];

    for (const rawItem of items) {
      const tier = TICKET_TIERS[rawItem?.tierId];
      const qty = Number(rawItem?.qty);
      if (!tier || !Number.isInteger(qty) || qty < 1 || qty > 500) {
        return res.status(400).json({ error: 'Invalid ticket tier or quantity (1-500 per tier).' });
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
    const now = new Date().toISOString();
    const ticketSignature = signTicket(bookingId, cleanPhone, totalAmount);

    const booking = await createBooking({
      id: bookingId,
      booker_name: cleanName,
      booker_email: cleanEmail,
      booker_phone: cleanPhone,
      guest_names: cleanGuests,
      items_json: JSON.stringify(normalizedItems),
      total_guests: totalGuests,
      total_amount: totalAmount,
      status: 'APPROVED',
      payment_mode: 'OWNER_DIRECT',
      utr_number: `OWNER-DIRECT-${bookingId}`,
      screenshot_base64: null,
      screenshot_mime: null,
      payment_submitted_at: now,
      verified_at: now,
      verified_by: req.adminUser,
      rejection_reason: null,
      ticket_signature: ticketSignature,
      checked_in: 0,
      checked_in_at: null,
      expires_at: now,
      created_at: now,
    });

    const origin = `${req.protocol}://${req.get('host')}`;
    const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(bookingId)}&phone=${encodeURIComponent(cleanPhone)}`;
    const whatsappMessage = buildWhatsAppTicketMessage(booking, ticketUrl);
    const whatsappUrl = buildWhatsAppUrl(cleanPhone, whatsappMessage);

    let emailResult = { sent: false };
    if (bookerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      try {
        emailResult = await sendTicketEmail(booking, ticketUrl);
      } catch (mailErr) {
        console.error('Direct issue email warning:', mailErr.message);
      }
    }

    let whatsappCloudResult = { sent: false, mode: 'wa_me_link' };
    try {
      whatsappCloudResult = await sendWhatsAppCloudIfConfigured(cleanPhone, whatsappMessage);
    } catch (waErr) {
      console.error('WhatsApp Cloud API warning:', waErr.message);
    }

    await logAudit({
      bookingId,
      action: 'OWNER_DIRECT_TICKET_ISSUED',
      actor: req.adminUser,
      details: `${totalGuests} guest(s), ₹${totalAmount}, Buyer: ${cleanPhone}`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({
      ok: true,
      bookingId,
      status: 'APPROVED',
      totalAmount,
      totalGuests,
      ticketUrl,
      whatsappUrl,
      whatsappCloudResult,
      emailResult,
    });
  } catch (err) {
    console.error('Error in direct-issue:', err);
    res.status(500).json({ error: 'Could not issue direct ticket.' });
  }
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

    const whatsappMessage = buildWhatsAppTicketMessage(updatedBooking, ticketUrl);
    const whatsappUrl = buildWhatsAppUrl(booking.booker_phone, whatsappMessage);
    let whatsappCloudResult = { sent: false, mode: 'wa_me_link' };
    try {
      whatsappCloudResult = await sendWhatsAppCloudIfConfigured(booking.booker_phone, whatsappMessage);
    } catch (waErr) {
      console.error('WhatsApp Cloud API warning:', waErr.message);
    }

    await logAudit({
      bookingId,
      action: 'PAYMENT_APPROVED_TICKET_ISSUED',
      actor: req.adminUser,
      details: `Email sent: ${emailResult.sent}, WA: ${whatsappCloudResult.mode}`,
      ipAddress: getClientIp(req),
    });

    res.json({
      ok: true,
      bookingId,
      status: 'APPROVED',
      emailResult,
      whatsappCloudResult,
      whatsappUrl,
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

// Update Owner UPI ID, Name & WhatsApp
app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  const { ownerUpiId, ownerName, ownerWhatsapp } = req.body || {};
  const cleanUpi = String(ownerUpiId || '').trim();
  const cleanName = String(ownerName || '').trim();
  const cleanWa = String(ownerWhatsapp || '').replace(/\D/g, '');

  if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(cleanUpi)) {
    return res.status(400).json({ error: 'Please enter a valid UPI ID (e.g. name@okaxis).' });
  }
  if (cleanName.length < 2 || cleanName.length > 60) {
    return res.status(400).json({ error: 'Please enter a valid payee name.' });
  }
  if (cleanWa && cleanWa.length < 10) {
    return res.status(400).json({ error: 'Please enter a valid Owner WhatsApp number (e.g. 917795803100).' });
  }

  await setSetting('owner_upi_id', cleanUpi);
  await setSetting('owner_name', cleanName);
  if (cleanWa) {
    const formattedWa = cleanWa.length === 10 ? `91${cleanWa}` : cleanWa;
    await setSetting('owner_whatsapp', formattedWa);
  }

  await logAudit({
    action: 'SETTINGS_UPDATED',
    actor: req.adminUser,
    details: `UPI: ${cleanUpi}, Name: ${cleanName}, WA: ${cleanWa}`,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, ownerUpiId: cleanUpi, ownerName: cleanName, ownerWhatsapp: cleanWa });
});

// Owner Coupon Management (Boss Only)
app.get('/api/admin/coupons', requireAdmin, async (req, res) => {
  const coupons = await listCoupons();
  res.json({ coupons });
});

app.post('/api/admin/coupons', requireAdmin, async (req, res) => {
  const { code, discountPercent, maxUses, note } = req.body || {};
  const cleanCode = String(code || '').trim().toUpperCase();
  const pct = Number(discountPercent);
  const parsedMax = maxUses === '' || maxUses === null || maxUses === undefined ? null : Number(maxUses);

  if (!/^[A-Z0-9_-]{3,24}$/.test(cleanCode)) {
    return res.status(400).json({ error: 'Coupon code must be 3-24 uppercase letters/numbers (e.g. FAMILY15).' });
  }
  if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
    return res.status(400).json({ error: 'Discount percent must be between 1 and 100.' });
  }
  if (parsedMax !== null && (!Number.isInteger(parsedMax) || parsedMax < 1)) {
    return res.status(400).json({ error: 'Max uses must be a positive integer or blank for unlimited.' });
  }

  const existing = await getCoupon(cleanCode);
  const coupon = await upsertCoupon({
    code: cleanCode,
    discountPercent: Math.round(pct),
    active: true,
    maxUses: parsedMax,
    usedCount: existing ? existing.usedCount || 0 : 0,
    note: String(note || '').trim().slice(0, 120),
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
  });

  await logAudit({
    action: 'COUPON_SAVED',
    actor: req.adminUser,
    details: `${coupon.code} (${coupon.discountPercent}% off)`,
    ipAddress: getClientIp(req),
  });

  res.status(201).json({ ok: true, coupon });
});

app.post('/api/admin/coupons/:code/toggle', requireAdmin, async (req, res) => {
  const coupon = await getCoupon(req.params.code);
  if (!coupon) return res.status(404).json({ error: 'Coupon not found.' });
  const updated = await upsertCoupon({ ...coupon, active: !coupon.active });
  res.json({ ok: true, coupon: updated });
});

app.delete('/api/admin/coupons/:code', requireAdmin, async (req, res) => {
  await deleteCoupon(req.params.code);
  res.json({ ok: true });
});

// Gate Entry QR Verification & Check-in
app.post('/api/admin/verify-ticket', requireAdmin, async (req, res) => {
  const { bookingId, signature, markCheckedIn } = req.body || {};
  const cleanId = String(bookingId || '').trim().toUpperCase();

  const booking = await getBooking(cleanId);
  if (!booking) {
    return res.status(404).json({ valid: false, error: 'Ticket ID not found.' });
  }
  if (booking.status !== 'CONFIRMED' && booking.status !== 'APPROVED') {
    return res.status(400).json({
      valid: false,
      error: `Ticket is NOT confirmed (Status: ${booking.status}).`,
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
