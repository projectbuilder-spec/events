const nodemailer = require('nodemailer');
const QRCode = require('qrcode');

function isSmtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

async function sendTicketEmail(booking, ticketUrl, eventConfig = {}) {
  if (!isSmtpConfigured()) {
    return { sent: false, reason: 'SMTP not configured; soft-copy ticket is available via Booking Status / Ticket Pass page.' };
  }

  const eventName = eventConfig.eventName || 'New Year Celebration 2027';
  const venue = eventConfig.venue || 'Hidden Leaf, Shivamogga, Karnataka';
  const dateLabel = eventConfig.dateLabel || 'December 31, 2026 • 7:00 PM Onwards';

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  const qrPayload = JSON.stringify({
    id: booking.id,
    sig: booking.ticket_signature,
  });
  const qrBuffer = await QRCode.toBuffer(qrPayload, {
    width: 260,
    margin: 2,
    color: { dark: '#1a0a0e', light: '#ffffff' },
  });
  let pdfBuffer = null;
  try {
    const { generateTicketPdfBuffer } = require('./pdf');
    pdfBuffer = await generateTicketPdfBuffer(booking, eventConfig);
  } catch (pdfErr) {
    console.warn('PDF attachment skipped:', pdfErr.message);
  }

  const items = JSON.parse(booking.items_json || '[]');
  const itemsHtml = items
    .map(
      (item) =>
        `<tr>
          <td style="padding:8px 0;border-bottom:1px solid #3d2817;color:#f5e6c8;">${item.name} × ${item.qty}</td>
          <td style="padding:8px 0;border-bottom:1px solid #3d2817;text-align:right;color:#f5c542;font-weight:bold;">₹${(item.unitPrice * item.qty).toLocaleString('en-IN')}</td>
        </tr>`
    )
    .join('');

  const ticketsList = Array.isArray(booking.tickets) ? booking.tickets : [];
  const ticketsHtml = ticketsList.length
    ? `<div style="background:rgba(255,255,255,0.04);border:1px solid rgba(212,175,55,0.3);border-radius:10px;padding:12px;margin-bottom:16px;">
         <div style="font-size:11px;color:#d4af37;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">Attendee Ticket IDs</div>
         ${ticketsList.map((t) => `<div style="font-size:13px;color:#f5e6c8;margin:3px 0;"><strong>${t.ticketId}</strong> — ${t.attendeeName} (${t.tierName})</div>`).join('')}
       </div>`
    : '';

  const payRef = booking.phonepe_transaction_id || booking.merchant_order_id || booking.utr_number || '';

  const html = `
  <div style="background:#0d0608;padding:32px 16px;font-family:'Segoe UI',Arial,sans-serif;color:#f5e6c8;">
    <div style="max-width:600px;margin:0 auto;background:linear-gradient(145deg,#1c0b10,#12070a);border:2px solid #d4af37;border-radius:16px;overflow:hidden;">
      <div style="background:linear-gradient(90deg,#7a1118,#b8860b,#7a1118);padding:20px 24px;text-align:center;">
        <p style="margin:0;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#fff3cd;">MALGUDI EVENTS PRESENTS</p>
        <h1 style="margin:6px 0 4px;font-size:26px;color:#ffffff;">✨ ${eventName} ✨</h1>
        <p style="margin:0;font-size:14px;color:#ffe08a;">${venue} • ${dateLabel}</p>
      </div>
      <div style="padding:24px;">
        <div style="background:rgba(212,175,55,0.12);border:1px solid rgba(212,175,55,0.4);border-radius:10px;padding:14px;margin-bottom:20px;text-align:center;">
          <span style="font-size:12px;color:#d4af37;letter-spacing:1.5px;text-transform:uppercase;">OFFICIAL VERIFIED E-PASS</span>
          <div style="font-size:24px;font-weight:bold;color:#ffffff;margin-top:4px;">${booking.id}</div>
        </div>
        <p style="margin:0 0 14px;font-size:15px;">Dear <strong>${booking.booker_name}</strong>,</p>
        <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#e5d3b3;">
          Your booking payment${payRef ? ` (Ref: <strong style="color:#f5c542;">${payRef}</strong>)` : ''} is confirmed! Your downloadable PDF E-Ticket is attached to this email.
        </p>
        ${ticketsHtml}
        <table style="width:100%;border-collapse:collapse;margin-bottom:20px;font-size:14px;">
          ${itemsHtml}
          <tr>
            <td style="padding:12px 0 0;font-weight:bold;color:#ffffff;">Total Paid (${booking.total_guests} Guest${booking.total_guests > 1 ? 's' : ''})</td>
            <td style="padding:12px 0 0;text-align:right;font-weight:bold;color:#f5c542;font-size:18px;">₹${Number(booking.total_amount).toLocaleString('en-IN')}</td>
          </tr>
        </table>
        <div style="text-align:center;background:#ffffff;padding:16px;border-radius:12px;margin:20px auto;width:fit-content;">
          <img src="cid:ticketqr" alt="Entry QR Code" style="width:200px;height:200px;display:block;" />
        </div>
        <p style="text-align:center;font-size:12px;color:#cbb89d;margin:0 0 20px;">
          Present this QR code at ${venue}. Valid for ${booking.total_guests} guest(s).
        </p>
        <div style="text-align:center;">
          <a href="${ticketUrl}" style="display:inline-block;background:linear-gradient(90deg,#d4af37,#f5c542);color:#1a0a0e;text-decoration:none;font-weight:bold;padding:12px 28px;border-radius:999px;font-size:14px;">View &amp; Download Full Pass</a>
        </div>
      </div>
      <div style="background:#0a0406;padding:14px 24px;text-align:center;font-size:12px;color:#9e8b70;border-top:1px solid #2b1810;">
        Malgudi Events • Helpline: 77958 03100 / 82771 65771 • @malgudievents_official
      </div>
    </div>
  </div>`;

  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: booking.booker_email,
    subject: `🎉 Your Malgudi Events E-Ticket (${booking.id})`,
    html,
    attachments: [
      {
        filename: `${booking.id}-qr.png`,
        content: qrBuffer,
        cid: 'ticketqr',
      },
      ...(pdfBuffer
        ? [
            {
              filename: `${booking.id}-ticket.pdf`,
              content: pdfBuffer,
              contentType: 'application/pdf',
            },
          ]
        : []),
    ],
  });

  return { sent: true };
}

/**
 * Optional WhatsApp Cloud API integration (if WHATSAPP_CLOUD_TOKEN & WHATSAPP_PHONE_NUMBER_ID are set).
 * Always falls back gracefully to wa.me deep links.
 */
async function sendWhatsAppTicketNotification(booking, ticketUrl, eventConfig = {}) {
  const token = process.env.WHATSAPP_CLOUD_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) {
    return { sent: false, mode: 'wa_link_only' };
  }

  const eventName = eventConfig.eventName || 'New Year Celebration 2027';
  const venue = eventConfig.venue || 'Hidden Leaf, Shivamogga';
  const dateLabel = eventConfig.dateLabel || 'Dec 31 • 7:00 PM';
  const ticketIds = (booking.tickets || []).map((t) => t.ticketId).join(', ') || booking.id;

  const text = [
    `🎉 *${eventName} — CONFIRMED E-TICKET*`,
    `Booking ID: *${booking.id}*`,
    `Ticket IDs: *${ticketIds}*`,
    `Guest: ${booking.booker_name} (${booking.total_guests} guest(s))`,
    `Venue: ${venue}`,
    `Date: ${dateLabel}`,
    `Download QR & PDF Pass: ${ticketUrl}`,
  ].join('\n');

  const res = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: `91${booking.booker_phone}`,
      type: 'text',
      text: { body: text },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { sent: false, reason: `WhatsApp API ${res.status}: ${errText}` };
  }
  return { sent: true, mode: 'whatsapp_cloud_api' };
}

module.exports = {
  isSmtpConfigured,
  sendTicketEmail,
  sendWhatsAppTicketNotification,
};
