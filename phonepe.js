const crypto = require('node:crypto');
const { safeEqual } = require('./security');

const PHONEPE_URLS = {
  SANDBOX: {
    auth: 'https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token',
    pay: 'https://api-preprod.phonepe.com/apis/pg-sandbox/checkout/v2/pay',
    status: 'https://api-preprod.phonepe.com/apis/pg-sandbox/checkout/v2/order',
    refund: 'https://api-preprod.phonepe.com/apis/pg-sandbox/payments/v2/refund',
  },
  PRODUCTION: {
    auth: 'https://api.phonepe.com/apis/identity-manager/v1/oauth/token',
    pay: 'https://api.phonepe.com/apis/pg/checkout/v2/pay',
    status: 'https://api.phonepe.com/apis/pg/checkout/v2/order',
    refund: 'https://api.phonepe.com/apis/pg/payments/v2/refund',
  },
};

let cachedToken = null;
let cachedTokenExpiresAtMs = 0;

function getPhonePeEnv() {
  const raw = String(process.env.PHONEPE_ENV || 'SANDBOX').trim().toUpperCase();
  return raw === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX';
}

function getEndpoints() {
  return PHONEPE_URLS[getPhonePeEnv()];
}

function isPhonePeConfigured() {
  return Boolean(
    process.env.PHONEPE_CLIENT_ID &&
    process.env.PHONEPE_CLIENT_SECRET
  );
}

/**
 * Fetch and cache PhonePe OAuth2 O-Bearer access token.
 * Credentials remain strictly server-side.
 */
async function getAccessToken(forceRefresh = false) {
  if (!isPhonePeConfigured()) {
    const err = new Error('PhonePe Payment Gateway credentials are not configured on the server.');
    err.statusCode = 503;
    throw err;
  }

  const now = Date.now();
  if (!forceRefresh && cachedToken && cachedTokenExpiresAtMs - 60_000 > now) {
    return cachedToken;
  }

  const endpoints = getEndpoints();
  const params = new URLSearchParams({
    client_id: process.env.PHONEPE_CLIENT_ID,
    client_secret: process.env.PHONEPE_CLIENT_SECRET,
    client_version: String(process.env.PHONEPE_CLIENT_VERSION || '1'),
    grant_type: 'client_credentials',
  });

  const res = await fetch(endpoints.auth, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: params.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const err = new Error(data.message || data.error_description || `PhonePe OAuth failed (${res.status})`);
    err.statusCode = res.status >= 400 ? res.status : 502;
    err.providerResponse = data;
    throw err;
  }

  cachedToken = data.access_token;
  // expires_at from PhonePe is epoch seconds
  const expiresAtSec = Number(data.expires_at || 0);
  cachedTokenExpiresAtMs = expiresAtSec > 0 ? expiresAtSec * 1000 : now + 50 * 60 * 1000;
  return cachedToken;
}

/**
 * Initiate a PhonePe Standard Checkout v2 payment session.
 * Returns redirectUrl and PhonePe orderId.
 */
async function createPhonePePayment({
  merchantOrderId,
  amountPaise,
  redirectUrl,
  message = 'Malgudi Events Ticket Booking',
  expireAfterSeconds = 1200,
  metaInfo = {},
}) {
  const token = await getAccessToken();
  const endpoints = getEndpoints();

  const body = {
    merchantOrderId,
    amount: Math.round(Number(amountPaise)),
    expireAfter: expireAfterSeconds,
    paymentFlow: {
      type: 'PG_CHECKOUT',
      message: String(message).slice(0, 100),
      merchantUrls: {
        redirectUrl,
      },
    },
    metaInfo,
  };

  let res = await fetch(endpoints.pay, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `O-Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

  if (res.status === 401) {
    const refreshed = await getAccessToken(true);
    res = await fetch(endpoints.pay, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `O-Bearer ${refreshed}`,
      },
      body: JSON.stringify(body),
    });
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.redirectUrl) {
    const err = new Error(data.message || `PhonePe create payment failed (${res.status})`);
    err.statusCode = res.status >= 400 ? res.status : 502;
    err.providerResponse = data;
    throw err;
  }

  return {
    orderId: data.orderId || '',
    state: data.state || 'PENDING',
    expireAt: data.expireAt || null,
    redirectUrl: data.redirectUrl,
    raw: data,
  };
}

/**
 * Verify payment status directly with PhonePe Order Status API v2.
 * Never trust browser redirects or frontend callbacks alone.
 */
async function getPhonePeOrderStatus(merchantOrderId) {
  const token = await getAccessToken();
  const endpoints = getEndpoints();
  const url = `${endpoints.status}/${encodeURIComponent(merchantOrderId)}/status?details=true`;

  let res = await fetch(url, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `O-Bearer ${token}`,
    },
  });

  if (res.status === 401) {
    const refreshed = await getAccessToken(true);
    res = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `O-Bearer ${refreshed}`,
      },
    });
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `PhonePe status check failed (${res.status})`);
    err.statusCode = res.status >= 400 ? res.status : 502;
    err.providerResponse = data;
    throw err;
  }

  return data;
}

/**
 * Initiate a refund via PhonePe Payments v2 Refund API.
 */
async function initiatePhonePeRefund({ merchantRefundId, originalMerchantOrderId, amountPaise }) {
  const token = await getAccessToken();
  const endpoints = getEndpoints();

  const body = {
    merchantRefundId: String(merchantRefundId).slice(0, 63),
    originalMerchantOrderId,
    amount: Math.round(Number(amountPaise)),
  };

  let res = await fetch(endpoints.refund, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `O-Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

  if (res.status === 401) {
    const refreshed = await getAccessToken(true);
    res = await fetch(endpoints.refund, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `O-Bearer ${refreshed}`,
      },
      body: JSON.stringify(body),
    });
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `PhonePe refund failed (${res.status})`);
    err.statusCode = res.status >= 400 ? res.status : 502;
    err.providerResponse = data;
    throw err;
  }

  return data;
}

/**
 * Verify PhonePe Webhook Authorization header.
 * PhonePe v2 sends SHA256(username:password) in the Authorization header.
 */
function verifyPhonePeWebhookAuth(authorizationHeader) {
  const username = process.env.PHONEPE_WEBHOOK_USERNAME || '';
  const password = process.env.PHONEPE_WEBHOOK_PASSWORD || '';
  if (!username || !password) {
    return { ok: false, reason: 'Webhook credentials not configured on server.' };
  }
  if (!authorizationHeader || typeof authorizationHeader !== 'string') {
    return { ok: false, reason: 'Missing Authorization header.' };
  }

  const rawHeader = authorizationHeader.trim();
  const expectedSha256Hex = crypto
    .createHash('sha256')
    .update(`${username}:${password}`)
    .digest('hex');

  // Support direct SHA-256 hex or "SHA256 <hex>" / "Bearer <hex>" prefix if present
  const normalizedIncoming = rawHeader.replace(/^(SHA256|Bearer)\s+/i, '').trim().toLowerCase();
  if (safeEqual(normalizedIncoming, expectedSha256Hex.toLowerCase())) {
    return { ok: true };
  }

  return { ok: false, reason: 'Invalid webhook Authorization signature.' };
}

function clearTokenCache() {
  cachedToken = null;
  cachedTokenExpiresAtMs = 0;
}

module.exports = {
  getPhonePeEnv,
  isPhonePeConfigured,
  getAccessToken,
  createPhonePePayment,
  getPhonePeOrderStatus,
  initiatePhonePeRefund,
  verifyPhonePeWebhookAuth,
  clearTokenCache,
};
