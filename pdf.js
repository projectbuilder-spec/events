const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

/**
 * Generate a downloadable PDF E-Ticket buffer with embedded Gate Entry QR & Attendee Ticket IDs.
 */
async function generateTicketPdfBuffer(booking, eventConfig = {}) {
  const eventName = eventConfig.eventName || 'NEW YEAR CELEBRATION 2027';
  const venue = eventConfig.venue || 'Hidden Leaf, Shivamogga, Karnataka';
  const dateLabel = eventConfig.dateLabel || 'December 31, 2026 • 7:00 PM Onwards';

  const qrPayload = JSON.stringify({
    id: booking.id,
    sig: booking.ticket_signature,
  });
  const qrBuffer = await QRCode.toBuffer(qrPayload, {
    width: 240,
    margin: 2,
    color: { dark: '#1a0a0e', light: '#ffffff' },
  });

  const items = JSON.parse(booking.items_json || '[]');
  const tickets = Array.isArray(booking.tickets) ? booking.tickets : [];
  const ticketIdsStr = tickets.map((t) => `${t.ticketId} (${t.attendeeName})`).join(', ');
  const payRef =
    booking.phonepe_transaction_id ||
    booking.merchant_order_id ||
    booking.utr_number ||
    'CONFIRMED';

  return await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A5', layout: 'landscape', margin: 28 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width;
    const H = doc.page.height;

    // Deep New Year background
    doc.rect(0, 0, W, H).fill('#140509');

    // Gold border
    doc.lineWidth(3).strokeColor('#f5c542').rect(14, 14, W - 28, H - 28).stroke();

    // Header band
    doc.rect(16, 16, W - 32, 66).fill('#7a1118');
    doc.fillColor('#ffe699').fontSize(9).font('Helvetica-Bold').text('MALGUDI EVENTS PRESENTS', 30, 26, { align: 'center' });
    doc.fillColor('#ffffff').fontSize(18).font('Helvetica-Bold').text(eventName.toUpperCase().slice(0, 44), 30, 39, { align: 'center' });
    doc.fillColor('#ffe699').fontSize(8.5).font('Helvetica').text(`${venue}  •  ${dateLabel}`, 30, 64, { align: 'center' });

    // Left details column
    let y = 98;
    doc.fillColor('#f5c542').fontSize(9).font('Helvetica-Bold').text('OFFICIAL CONFIRMED E-TICKET', 34, y);
    y += 15;
    doc.fillColor('#ffffff').fontSize(15).font('Helvetica-Bold').text(booking.id, 34, y);
    y += 22;

    doc.fillColor('#d2bfa3').fontSize(9).font('Helvetica').text('Pass Holder:', 34, y);
    doc.fillColor('#ffffff').fontSize(11.5).font('Helvetica-Bold').text(`${booking.booker_name}  (+91 ${booking.booker_phone})`, 105, y - 2);
    y += 18;

    if (booking.guest_names) {
      doc.fillColor('#d2bfa3').fontSize(9).font('Helvetica').text('Co-Guests:', 34, y);
      doc.fillColor('#f5e6c8').fontSize(9.5).font('Helvetica').text(booking.guest_names.slice(0, 55), 105, y - 1);
      y += 16;
    }

    doc.fillColor('#d2bfa3').fontSize(9).font('Helvetica').text('Admits:', 34, y);
    doc.fillColor('#ffffff').fontSize(10).font('Helvetica-Bold').text(`${booking.total_guests} Guest(s)`, 105, y - 1);
    y += 16;

    if (ticketIdsStr) {
      doc.fillColor('#d2bfa3').fontSize(8.5).font('Helvetica').text('Ticket IDs:', 34, y);
      doc.fillColor('#fde68a').fontSize(8).font('Helvetica-Bold').text(ticketIdsStr.slice(0, 95), 105, y, { width: 255 });
      y += ticketIdsStr.length > 48 ? 22 : 15;
    }

    doc.fillColor('#f5c542').fontSize(9).font('Helvetica-Bold').text('BOOKED PASSES', 34, y);
    y += 13;
    for (const item of items) {
      doc.fillColor('#f5e6c8').fontSize(9.5).font('Helvetica').text(`${item.name} x ${item.qty}`, 34, y);
      doc.fillColor('#f5c542').fontSize(9.5).font('Helvetica-Bold').text(`Rs. ${(item.unitPrice * item.qty).toLocaleString('en-IN')}`, 250, y, { width: 90, align: 'right' });
      y += 15;
    }

    y += 4;
    doc.moveTo(34, y).lineTo(340, y).strokeColor('#5a3921').lineWidth(1).stroke();
    y += 8;
    doc.fillColor('#86efac').fontSize(11).font('Helvetica-Bold').text(`Total Paid: Rs. ${Number(booking.total_amount).toLocaleString('en-IN')}`, 34, y);
    y += 15;
    doc.fillColor('#d2bfa3').fontSize(8).font('Helvetica').text(`PhonePe / Pay Ref: ${payRef}`, 34, y);

    // Right QR box
    const qrX = W - 195;
    const qrY = 102;
    doc.roundedRect(qrX, qrY, 160, 192, 10).fill('#ffffff');
    doc.image(qrBuffer, qrX + 14, qrY + 10, { width: 132, height: 132 });
    doc.fillColor('#1a070b').fontSize(9).font('Helvetica-Bold').text('GATE ENTRY QR', qrX, qrY + 150, { width: 160, align: 'center' });
    doc.fillColor('#57473c').fontSize(7.5).font('Helvetica').text('HMAC-SHA256 Verified Pass', qrX, qrY + 164, { width: 160, align: 'center' });

    // Footer
    doc.fillColor('#9e8b70').fontSize(8).font('Helvetica').text(
      '7:00 PM Entry • 7:30 PM Glam Ramp Walk • 8:30 PM Live Show & Food • 11:59 PM Countdown | Helpline: 77958 03100',
      28,
      H - 36,
      { width: W - 56, align: 'center' }
    );

    doc.end();
  });
}

module.exports = {
  generateTicketPdfBuffer,
};
