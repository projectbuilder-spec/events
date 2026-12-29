const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

// Configure isolated test environment before loading app
process.env.NODE_ENV = 'test';
process.env.APP_SECRET = 'test-secret-malgudi-2027';
process.env.ADMIN_USERNAME = 'owner';
process.env.ADMIN_PASSWORD = 'TestPassword@2027';
process.env.PHONEPE_ENV = 'SANDBOX';
process.env.PHONEPE_CLIENT_ID = 'TEST_CLIENT_ID';
process.env.PHONEPE_CLIENT_SECRET = 'TEST_CLIENT_SECRET';
process.env.PHONEPE_CLIENT_VERSION = '1';
process.env.PHONEPE_WEBHOOK_USERNAME = 'pp_hook_user';
process.env.PHONEPE_WEBHOOK_PASSWORD = 'pp_hook_pass';

const originalFetch = global.fetch;
let mockPhonePeState = 'COMPLETED';

// Intercept only PhonePe outbound API calls; pass localhost calls through
global.fetch = async (url, opts = {}) => {
  const urlStr = String(url);
  if (urlStr.includes('phonepe.com')) {
    if (urlStr.includes('/v1/oauth/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'mock_oauth_token_123',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          token_type: 'O-Bearer',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/checkout/v2/pay')) {
      return new Response(
        JSON.stringify({
          orderId: 'OMO_TEST_999',
          state: 'PENDING',
          redirectUrl: 'https://mercury-uat.phonepe.com/transact/test',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/checkout/v2/order/')) {
      return new Response(
        JSON.stringify({
          orderId: 'OMO_TEST_999',
          state: mockPhonePeState,
          amount: 149900,
          paymentDetails: [
            {
              transactionId: `T_${Date.now()}`,
              state: mockPhonePeState,
              amount: 149900,
              paymentMode: { type: 'UPI' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/payments/v2/refund')) {
      return new Response(
        JSON.stringify({
          refundId: 'OMR_TEST_555',
          state: 'PENDING',
          amount: 149900,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
  }
  return originalFetch(url, opts);
};

const app = require('../server');

let server;
let baseUrl;
let adminCookie = '';
let createdBookingId = '';
let createdMerchantOrderId = '';
let createdTicketId = '';

describe('Malgudi Events PhonePe PG & Ticketing API Tests', () => {
  before(async () => {
    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    global.fetch = originalFetch;
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('GET /api/event-info returns PhonePe config & bank details without Razorpay', async () => {
    const res = await originalFetch(`${baseUrl}/api/event-info`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.razorpayKeyId, undefined);
    assert.equal(data.phonepeEnabled, true);
    assert.equal(data.phonepeEnv, 'SANDBOX');
    assert.equal(data.bankDetails.accountNumber, '19152210013536');
    assert.equal(data.bankDetails.ifsc, 'CNRB0011900');
    assert.equal(data.bankDetails.upiId, 'mamathadhatri@ybl');
    assert.ok(Array.isArray(data.tiers) && data.tiers.length >= 5);
  });

  it('POST /api/bookings/init creates booking with UPI QR and bank details', async () => {
    const res = await originalFetch(`${baseUrl}/api/bookings/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookerName: 'Aarav Test',
        bookerPhone: '9876543210',
        bookerEmail: 'aarav@example.com',
        guestNames: 'Priya Test',
        items: [{ tierId: 'couple', qty: 1 }],
      }),
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.ok(data.bookingId.startsWith('ME27-'));
    assert.equal(data.totalAmount, 2499);
    assert.equal(data.totalGuests, 2);
    assert.ok(data.upi.qrDataUrl.startsWith('data:image/png;base64,'));
    createdBookingId = data.bookingId;
  });

  it('POST /api/phonepe/initiate calls PhonePe Checkout v2 and returns redirectUrl', async () => {
    const res = await originalFetch(`${baseUrl}/api/phonepe/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookingId: createdBookingId }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(data.merchantOrderId.startsWith('PP_'));
    assert.equal(data.redirectUrl, 'https://mercury-uat.phonepe.com/transact/test');
    createdMerchantOrderId = data.merchantOrderId;
  });

  it('GET /api/phonepe/status/:merchantOrderId verifies server-side and generates attendee tickets', async () => {
    mockPhonePeState = 'COMPLETED';
    const res = await originalFetch(`${baseUrl}/api/phonepe/status/${encodeURIComponent(createdMerchantOrderId)}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.verified, true);
    assert.equal(data.state, 'COMPLETED');
    assert.equal(data.status, 'CONFIRMED');
    assert.equal(data.tickets.length, 2);
    assert.ok(data.tickets[0].ticketId.startsWith('TKT-'));
    createdTicketId = data.tickets[0].ticketId;

    // Idempotency check: calling status again succeeds without error
    const res2 = await originalFetch(`${baseUrl}/api/phonepe/status/${encodeURIComponent(createdMerchantOrderId)}`);
    assert.equal(res2.status, 200);
    const data2 = await res2.json();
    assert.equal(data2.verified, true);
  });

  it('GET /api/bookings/:bookingId/pdf returns a valid PDF ticket', async () => {
    const res = await originalFetch(`${baseUrl}/api/bookings/${encodeURIComponent(createdBookingId)}/pdf?phone=9876543210`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.subarray(0, 4).toString('ascii') === '%PDF');
  });

  it('POST /api/phonepe/webhook rejects invalid Authorization and accepts valid SHA-256 Authorization', async () => {
    const badRes = await originalFetch(`${baseUrl}/api/phonepe/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'invalid_hash' },
      body: JSON.stringify({ event: 'checkout.order.completed', payload: {} }),
    });
    assert.equal(badRes.status, 401);

    const validHash = crypto.createHash('sha256').update('pp_hook_user:pp_hook_pass').digest('hex');
    const goodRes = await originalFetch(`${baseUrl}/api/phonepe/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: validHash },
      body: JSON.stringify({
        event: 'checkout.order.completed',
        payload: {
          merchantOrderId: createdMerchantOrderId,
          orderId: 'OMO_TEST_999',
          state: 'COMPLETED',
          metaInfo: { udf1: createdBookingId },
        },
      }),
    });
    assert.equal(goodRes.status, 200);
    const goodData = await goodRes.json();
    assert.equal(goodData.received, true);
  });

  it('Admin login, CSV export, QR check-in (with duplicate prevention), and refund work', async () => {
    const loginRes = await originalFetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'TestPassword@2027' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie');
    assert.ok(setCookie);
    adminCookie = setCookie.split(';')[0];

    const csvRes = await originalFetch(`${baseUrl}/api/admin/export-csv`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes(createdBookingId));
    assert.ok(csvText.includes(createdTicketId));

    // First check-in succeeds
    const check1 = await originalFetch(`${baseUrl}/api/admin/verify-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ ticketId: createdTicketId, markCheckedIn: true }),
    });
    assert.equal(check1.status, 200);
    const check1Data = await check1.json();
    assert.equal(check1Data.valid, true);
    assert.equal(check1Data.attendeeName, 'Aarav Test');

    // Duplicate check-in is blocked
    const check2 = await originalFetch(`${baseUrl}/api/admin/verify-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ ticketId: createdTicketId, markCheckedIn: true }),
    });
    assert.equal(check2.status, 409);

    // Refund invokes PhonePe Refund v2 API
    const refundRes = await originalFetch(`${baseUrl}/api/admin/bookings/${encodeURIComponent(createdBookingId)}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'Test refund' }),
    });
    assert.equal(refundRes.status, 200);
    const refundData = await refundRes.json();
    assert.equal(refundData.status, 'REFUNDED');
    assert.equal(refundData.phonepeRefund.refundId, 'OMR_TEST_555');
  });

  it('Manual Razorpay Payment Link submission creates pending booking, prevents duplicate refs, and issues tickets only after admin approval', async () => {
    const initRes = await originalFetch(`${baseUrl}/api/bookings/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookerName: 'Karthik Manual',
        bookerPhone: '9876501234',
        bookerEmail: 'karthik@example.com',
        items: [{ tierId: 'test_1rs', qty: 2 }],
      }),
    });
    assert.equal(initRes.status, 201);
    const initData = await initRes.json();

    const fd = new FormData();
    fd.append('paymentToken', initData.paymentToken);
    fd.append('paymentReference', 'pay_RzpLinkRef001');
    fd.append('amountPaid', String(initData.totalAmount));

    const submitRes = await originalFetch(`${baseUrl}/api/bookings/${encodeURIComponent(initData.bookingId)}/submit-proof`, {
      method: 'POST',
      body: fd,
    });
    assert.equal(submitRes.status, 200);
    const submitData = await submitRes.json();
    assert.equal(submitData.status, 'PENDING_VERIFICATION');
    assert.ok(submitData.message.includes('manually verified'));

    // Before approval, PDF ticket must be blocked
    const pdfBefore = await originalFetch(`${baseUrl}/api/bookings/${encodeURIComponent(initData.bookingId)}/pdf?phone=9876501234`);
    assert.equal(pdfBefore.status, 403);

    // Admin approves booking -> generates ticket IDs, QR, PDF
    const approveRes = await originalFetch(`${baseUrl}/api/admin/bookings/${encodeURIComponent(initData.bookingId)}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(approveRes.status, 200);
    const approveData = await approveRes.json();
    assert.equal(approveData.status, 'APPROVED');

    // Duplicate approval must be blocked (409)
    const approveDup = await originalFetch(`${baseUrl}/api/admin/bookings/${encodeURIComponent(initData.bookingId)}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(approveDup.status, 409);

    // After approval, PDF ticket is downloadable
    const pdfAfter = await originalFetch(`${baseUrl}/api/bookings/${encodeURIComponent(initData.bookingId)}/pdf?phone=9876501234`);
    assert.equal(pdfAfter.status, 200);
    assert.equal(pdfAfter.headers.get('content-type'), 'application/pdf');
  });
});
