# Malgudi Events — Deployment & PhonePe Payment Gateway Guide

## 1. PhonePe Merchant Onboarding Requirements
Before switching `PHONEPE_ENV` from `SANDBOX` to `PRODUCTION`, complete PhonePe Business onboarding:
1. Register on the [PhonePe Business Dashboard](https://business.phonepe.com/) with your business entity details, PAN, GST (if applicable), and bank account:
   - **Account Number:** `19152210013536`
   - **IFSC Code:** `CNRB0011900`
   - **UPI ID:** `mamathadhatri@ybl`
2. Request **Standard Checkout v2 API** access under **Developer Settings**.
3. Obtain your **Production Credentials**:
   - `PHONEPE_CLIENT_ID`
   - `PHONEPE_CLIENT_SECRET`
   - `PHONEPE_CLIENT_VERSION` (usually `1`)
4. Keep `PHONEPE_ENV=SANDBOX` until PhonePe approves your production merchant account and activates live keys.

---

## 2. Webhook Configuration (PhonePe Business Dashboard)
1. Go to **Developer Settings → Webhooks** in the PhonePe Business Dashboard.
2. Set the **Webhook Listener URL** to:
   ```
   https://<your-production-domain>/api/phonepe/webhook
   ```
3. Select **SHA (Username & Password)** authentication and configure a strong username and password.
4. Copy those exact values into your server environment variables:
   - `PHONEPE_WEBHOOK_USERNAME`
   - `PHONEPE_WEBHOOK_PASSWORD`
5. Subscribe to the following events:
   - `checkout.order.completed`
   - `checkout.order.failed`
   - `pg.refund.completed`
   - `pg.refund.failed`

> **Security Note:** Never expose `PHONEPE_CLIENT_ID`, `PHONEPE_CLIENT_SECRET`, `PHONEPE_WEBHOOK_USERNAME`, or `PHONEPE_WEBHOOK_PASSWORD` in frontend code. All PhonePe API calls and webhook verifications run strictly on the backend.

---

## 3. Production Environment Variables
Copy `.env.example` to `.env` (or configure in Vercel Project Settings → Environment Variables):

```env
PORT=3000
NODE_ENV=production

# Security (Use 32+ char random APP_SECRET and strong ADMIN_PASSWORD)
APP_SECRET=<generate-long-random-hex-secret>
ADMIN_USERNAME=owner
ADMIN_PASSWORD=<strong-owner-password>

# PhonePe Payment Gateway v2
PHONEPE_ENV=SANDBOX
PHONEPE_CLIENT_ID=<your-phonepe-client-id>
PHONEPE_CLIENT_SECRET=<your-phonepe-client-secret>
PHONEPE_CLIENT_VERSION=1
PHONEPE_WEBHOOK_USERNAME=<your-webhook-username>
PHONEPE_WEBHOOK_PASSWORD=<your-webhook-password>

# Direct UPI & Bank Fallback
OWNER_UPI_ID=mamathadhatri@ybl
OWNER_NAME=Malgudi Events
OWNER_WHATSAPP=917795803100

# SMTP Email (Recommended for automatic PDF ticket delivery)
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<your-smtp-email>
SMTP_PASS=<your-smtp-app-password>
SMTP_FROM="Malgudi Events <tickets@malgudievents.in>"

# Persistent Storage on Vercel Serverless (Upstash Redis / Vercel KV)
KV_REST_API_URL=<your-kv-rest-url>
KV_REST_API_TOKEN=<your-kv-rest-token>
```

---

## 4. Deployment Instructions

### Option A: Vercel (Recommended for Serverless)
1. Push the repository to GitHub/GitLab.
2. Import the project into Vercel.
3. Add **Upstash Redis / Vercel KV** (`KV_REST_API_URL` & `KV_REST_API_TOKEN`) so bookings, inventory, and ticket indexes persist across serverless invocations.
4. Set all production environment variables in Vercel.
5. Deploy and verify `https://<your-domain>/api/event-info`.

### Option B: Node.js / VPS / Render / Railway
1. Install dependencies:
   ```bash
   npm install --omit=dev
   ```
2. Configure `.env`.
3. Start the server:
   ```bash
   npm start
   ```
4. Ensure HTTPS is enabled (via Cloudflare, Nginx, or platform SSL) before registering the PhonePe webhook URL.
