const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const IS_VERCEL = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_KV = Boolean(KV_URL && KV_TOKEN);

// Local / tmp JSON store fallback (zero native dependencies, never crashes on Node 20/22)
const dataDir = IS_VERCEL
  ? path.join(os.tmpdir(), 'malgudi-data')
  : path.join(__dirname, 'data');

if (!USE_KV && !fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const storePath = path.join(dataDir, 'store.json');

function loadLocalStore() {
  if (!fs.existsSync(storePath)) {
    return { bookings: {}, utrIndex: {}, settings: {}, coupons: {}, auditLogs: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (!parsed.coupons) parsed.coupons = {};
    return parsed;
  } catch {
    return { bookings: {}, utrIndex: {}, settings: {}, coupons: {}, auditLogs: [] };
  }
}

function saveLocalStore(store) {
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2), 'utf8');
}

async function kvCommand(args) {
  const res = await fetch(KV_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KV_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) {
    throw new Error(`KV error ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data.result;
}

async function getSetting(key, fallback = '') {
  if (USE_KV) {
    const val = await kvCommand(['GET', `setting:${key}`]);
    return val !== null && val !== undefined ? val : fallback;
  }
  const store = loadLocalStore();
  return store.settings[key] !== undefined ? store.settings[key] : fallback;
}

async function setSetting(key, value) {
  if (USE_KV) {
    await kvCommand(['SET', `setting:${key}`, String(value)]);
    return;
  }
  const store = loadLocalStore();
  store.settings[key] = String(value);
  saveLocalStore(store);
}

async function createBooking(booking) {
  if (USE_KV) {
    await kvCommand(['SET', `booking:${booking.id}`, JSON.stringify(booking)]);
    await kvCommand(['LPUSH', 'bookings:ids', booking.id]);
    return booking;
  }
  const store = loadLocalStore();
  store.bookings[booking.id] = booking;
  saveLocalStore(store);
  return booking;
}

async function getBooking(bookingId) {
  if (USE_KV) {
    const raw = await kvCommand(['GET', `booking:${bookingId}`]);
    return raw ? JSON.parse(raw) : null;
  }
  const store = loadLocalStore();
  return store.bookings[bookingId] || null;
}

async function updateBooking(bookingId, patch) {
  const existing = await getBooking(bookingId);
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  if (USE_KV) {
    await kvCommand(['SET', `booking:${bookingId}`, JSON.stringify(updated)]);
    if (patch.utr_number) {
      await kvCommand(['SET', `utr:${patch.utr_number}`, bookingId]);
    }
    if (patch.razorpay_payment_id) {
      await kvCommand(['SET', `rzp_pay:${patch.razorpay_payment_id}`, bookingId]);
    }
    return updated;
  }
  const store = loadLocalStore();
  store.bookings[bookingId] = updated;
  if (patch.utr_number) {
    store.utrIndex[patch.utr_number] = bookingId;
  }
  if (patch.razorpay_payment_id) {
    store.rzpPayIndex = store.rzpPayIndex || {};
    store.rzpPayIndex[patch.razorpay_payment_id] = bookingId;
  }
  saveLocalStore(store);
  return updated;
}

async function findBookingIdByPaymentId(paymentId) {
  if (!paymentId) return null;
  if (USE_KV) {
    return await kvCommand(['GET', `rzp_pay:${paymentId}`]);
  }
  const store = loadLocalStore();
  return (store.rzpPayIndex && store.rzpPayIndex[paymentId]) || null;
}

async function findBookingIdByUtr(utrNumber) {
  if (USE_KV) {
    return await kvCommand(['GET', `utr:${utrNumber}`]);
  }
  const store = loadLocalStore();
  return store.utrIndex[utrNumber] || null;
}

async function listBookings(statusFilter = 'ALL') {
  let rows = [];
  if (USE_KV) {
    const ids = (await kvCommand(['LRANGE', 'bookings:ids', 0, 500])) || [];
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const b = await getBooking(id);
      if (b) rows.push(b);
    }
  } else {
    const store = loadLocalStore();
    rows = Object.values(store.bookings).sort(
      (a, b) => new Date(b.created_at) - new Date(a.created_at)
    );
  }
  if (statusFilter && statusFilter !== 'ALL') {
    if (statusFilter === 'CONFIRMED') {
      rows = rows.filter((r) => r.status === 'CONFIRMED' || r.status === 'APPROVED');
    } else {
      rows = rows.filter((r) => r.status === statusFilter);
    }
  }
  return rows;
}

async function getStats() {
  const all = await listBookings('ALL');
  let pendingCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;
  let verifiedRevenue = 0;
  let confirmedGuests = 0;

  for (const b of all) {
    if (b.status === 'PENDING_VERIFICATION' || b.status === 'PAYMENT_INITIATED') pendingCount++;
    if (b.status === 'REJECTED') rejectedCount++;
    if (b.status === 'APPROVED' || b.status === 'CONFIRMED') {
      approvedCount++;
      verifiedRevenue += Number(b.total_amount || 0);
      confirmedGuests += Number(b.total_guests || 0);
    }
  }

  return {
    totalBookings: all.length,
    pendingCount,
    approvedCount,
    rejectedCount,
    verifiedRevenue,
    confirmedGuests,
  };
}

async function logAudit({ bookingId = null, action, actor, details = '', ipAddress = '' }) {
  const entry = {
    booking_id: bookingId,
    action,
    actor,
    details,
    ip_address: ipAddress,
    created_at: new Date().toISOString(),
  };
  if (USE_KV) {
    await kvCommand(['LPUSH', 'audit:logs', JSON.stringify(entry)]);
    await kvCommand(['LTRIM', 'audit:logs', 0, 999]);
    return;
  }
  const store = loadLocalStore();
  store.auditLogs.unshift(entry);
  if (store.auditLogs.length > 1000) store.auditLogs.length = 1000;
  saveLocalStore(store);
}

const DEFAULT_COUPONS = [
  { code: 'FAMILY5', discountPercent: 5, active: true, maxUses: null, usedCount: 0, note: 'Boss Family 5% Off', createdAt: '2026-12-29T00:00:00.000Z' },
  { code: 'FAMILY10', discountPercent: 10, active: true, maxUses: null, usedCount: 0, note: 'Boss Family 10% Off', createdAt: '2026-12-29T00:00:00.000Z' },
];

async function ensureDefaultCoupons() {
  if (USE_KV) {
    const initialized = await kvCommand(['GET', 'coupons:seeded']);
    if (!initialized) {
      for (const c of DEFAULT_COUPONS) {
        await kvCommand(['SET', `coupon:${c.code}`, JSON.stringify(c)]);
        await kvCommand(['SADD', 'coupons:codes', c.code]);
      }
      await kvCommand(['SET', 'coupons:seeded', '1']);
    }
    return;
  }
  const store = loadLocalStore();
  if (!store.coupons || Object.keys(store.coupons).length === 0) {
    store.coupons = store.coupons || {};
    for (const c of DEFAULT_COUPONS) {
      store.coupons[c.code] = c;
    }
    saveLocalStore(store);
  }
}

async function getCoupon(code) {
  await ensureDefaultCoupons();
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  if (USE_KV) {
    const raw = await kvCommand(['GET', `coupon:${clean}`]);
    return raw ? JSON.parse(raw) : null;
  }
  const store = loadLocalStore();
  return store.coupons[clean] || null;
}

async function upsertCoupon(coupon) {
  await ensureDefaultCoupons();
  const clean = String(coupon.code || '').trim().toUpperCase();
  const normalized = { ...coupon, code: clean };
  if (USE_KV) {
    await kvCommand(['SET', `coupon:${clean}`, JSON.stringify(normalized)]);
    await kvCommand(['SADD', 'coupons:codes', clean]);
    return normalized;
  }
  const store = loadLocalStore();
  store.coupons[clean] = normalized;
  saveLocalStore(store);
  return normalized;
}

async function listCoupons() {
  await ensureDefaultCoupons();
  if (USE_KV) {
    const codes = (await kvCommand(['SMEMBERS', 'coupons:codes'])) || [];
    const list = [];
    for (const code of codes) {
      const c = await getCoupon(code);
      if (c) list.push(c);
    }
    return list.sort((a, b) => a.discountPercent - b.discountPercent);
  }
  const store = loadLocalStore();
  return Object.values(store.coupons || {}).sort((a, b) => a.discountPercent - b.discountPercent);
}

async function deleteCoupon(code) {
  const clean = String(code || '').trim().toUpperCase();
  if (USE_KV) {
    await kvCommand(['DEL', `coupon:${clean}`]);
    await kvCommand(['SREM', 'coupons:codes', clean]);
    return;
  }
  const store = loadLocalStore();
  if (store.coupons && store.coupons[clean]) {
    delete store.coupons[clean];
    saveLocalStore(store);
  }
}

module.exports = {
  IS_VERCEL,
  USE_KV,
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
};
