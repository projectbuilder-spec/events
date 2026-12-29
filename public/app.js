(() => {
  // Subtle golden New Year 2027 sparkle animation
  const canvas = document.getElementById('sparkles-canvas');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    let w = (canvas.width = window.innerWidth);
    let h = (canvas.height = window.innerHeight);
    window.addEventListener('resize', () => {
      w = canvas.width = window.innerWidth;
      h = canvas.height = window.innerHeight;
    });
    const particles = Array.from({ length: 48 }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      r: Math.random() * 2 + 0.8,
      vy: Math.random() * 0.45 + 0.15,
      vx: (Math.random() - 0.5) * 0.25,
      alpha: Math.random() * 0.65 + 0.2,
    }));
    function draw() {
      ctx.clearRect(0, 0, w, h);
      for (const p of particles) {
        p.y -= p.vy;
        p.x += p.vx;
        if (p.y < -10) {
          p.y = h + 10;
          p.x = Math.random() * w;
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(245, 197, 66, ${p.alpha})`;
        ctx.fill();
      }
      requestAnimationFrame(draw);
    }
    draw();
  }

  // Countdown to Jan 1, 2027 00:00:00 IST
  const targetTime = new Date('2027-01-01T00:00:00+05:30').getTime();
  function updateCountdown() {
    const diff = Math.max(0, targetTime - Date.now());
    const d = Math.floor(diff / (1000 * 60 * 60 * 24));
    const h = Math.floor((diff / (1000 * 60 * 60)) % 24);
    const m = Math.floor((diff / (1000 * 60)) % 60);
    const s = Math.floor((diff / 1000) % 60);
    const el = (id) => document.getElementById(id);
    if (el('cd-days')) {
      el('cd-days').textContent = String(d).padStart(2, '0');
      el('cd-hours').textContent = String(h).padStart(2, '0');
      el('cd-mins').textContent = String(m).padStart(2, '0');
      el('cd-secs').textContent = String(s).padStart(2, '0');
    }
  }
  updateCountdown();
  setInterval(updateCountdown, 1000);

  // State
  let tiers = [];
  const quantities = {};
  let razorpayKeyId = '';
  let appliedCoupon = null; // { code, discountPercent }
  let currentPaymentSession = null;
  let payTimerInterval = null;

  const globalAlert = document.getElementById('global-alert');
  function showAlert(msg, isError = true) {
    globalAlert.textContent = msg;
    globalAlert.className = `alert ${isError ? 'alert-error' : 'alert-success'}`;
    globalAlert.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function clearAlert() {
    globalAlert.classList.add('hidden');
  }

  async function loadTiers() {
    const res = await fetch('/api/event-info');
    const data = await res.json();
    tiers = data.tiers || [];
    razorpayKeyId = data.razorpayKeyId || '';
    for (const t of tiers) quantities[t.id] = 0;
    renderTiers();
    renderSummary();
  }

  function renderTiers() {
    const container = document.getElementById('tier-list');
    container.innerHTML = '';
    for (const tier of tiers) {
      const qty = quantities[tier.id] || 0;
      const card = document.createElement('div');
      card.className = `tier-card ${qty > 0 ? 'selected' : ''}`;
      card.innerHTML = `
        <div>
          <span class="tier-badge">${tier.badge}</span>
          <div class="tier-name">${tier.name}</div>
          <div class="tier-sub">${tier.subtitle}</div>
        </div>
        <div class="tier-right">
          <div class="tier-price">₹${tier.price.toLocaleString('en-IN')}</div>
          <div class="qty-control">
            <button type="button" class="qty-btn" data-action="dec" data-id="${tier.id}">−</button>
            <span class="qty-val">${qty}</span>
            <button type="button" class="qty-btn" data-action="inc" data-id="${tier.id}">+</button>
          </div>
        </div>
      `;
      container.appendChild(card);
    }

    container.querySelectorAll('.qty-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        if (action === 'inc' && quantities[id] < 20) quantities[id]++;
        if (action === 'dec' && quantities[id] > 0) quantities[id]--;
        renderTiers();
        renderSummary();
      });
    });
  }

  function renderSummary() {
    const summaryEl = document.getElementById('order-summary');
    const btn = document.getElementById('init-pay-btn');
    let total = 0;
    let totalGuests = 0;
    const lines = [];

    for (const tier of tiers) {
      const qty = quantities[tier.id] || 0;
      if (qty > 0) {
        const sub = tier.price * qty;
        total += sub;
        totalGuests += tier.guestsPerUnit * qty;
        lines.push(`
          <div class="summary-line">
            <span>${tier.name} × ${qty}</span>
            <span>₹${sub.toLocaleString('en-IN')}</span>
          </div>
        `);
      }
    }

    if (lines.length === 0) {
      summaryEl.innerHTML = `
        <div class="summary-line"><span style="color:var(--text-muted);">No passes selected yet</span><span>₹0</span></div>
        <div class="summary-total"><span>Total Payable</span><span>₹0</span></div>
      `;
      btn.disabled = true;
    } else {
      const discount = appliedCoupon ? Math.round((total * appliedCoupon.discountPercent) / 100) : 0;
      const finalTotal = Math.max(1, total - discount);
      summaryEl.innerHTML = `
        ${lines.join('')}
        <div class="summary-line"><span style="color:var(--text-muted);">Total Guests Admitted</span><span>${totalGuests} Guest${totalGuests > 1 ? 's' : ''}</span></div>
        ${appliedCoupon ? `<div class="summary-line" style="color:#86efac;"><span>Coupon ${appliedCoupon.code} (${appliedCoupon.discountPercent}% OFF)</span><span>−₹${discount.toLocaleString('en-IN')}</span></div>` : ''}
        <div class="summary-total"><span>Total Payable</span><span>₹${finalTotal.toLocaleString('en-IN')}</span></div>
      `;
      btn.disabled = false;
    }
  }

  document.getElementById('apply-coupon-btn').addEventListener('click', async () => {
    const code = document.getElementById('couponInput').value.trim().toUpperCase();
    const fb = document.getElementById('coupon-feedback');
    if (!code) {
      appliedCoupon = null;
      fb.textContent = '';
      renderSummary();
      return;
    }
    try {
      const res = await fetch('/api/coupons/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Invalid coupon');
      appliedCoupon = { code: data.code, discountPercent: data.discountPercent };
      fb.style.color = '#86efac';
      fb.textContent = `✓ Coupon ${data.code} applied (${data.discountPercent}% off)!`;
      renderSummary();
    } catch (err) {
      appliedCoupon = null;
      fb.style.color = '#fca5a5';
      fb.textContent = err.message;
      renderSummary();
    }
  });

  // Step 1 Submit -> Initialize UPI Payment
  document.getElementById('booking-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();

    const items = tiers
      .filter((t) => quantities[t.id] > 0)
      .map((t) => ({ tierId: t.id, qty: quantities[t.id] }));

    if (items.length === 0) {
      return showAlert('Please select at least one ticket pass.');
    }

    const btn = document.getElementById('init-pay-btn');
    btn.disabled = true;
    btn.textContent = 'Initializing Secure Payment...';

    try {
      const payload = {
        bookerName: document.getElementById('bookerName').value.trim(),
        bookerPhone: document.getElementById('bookerPhone').value.trim(),
        bookerEmail: document.getElementById('bookerEmail').value.trim(),
        guestNames: document.getElementById('guestNames').value.trim(),
        couponCode: appliedCoupon ? appliedCoupon.code : '',
        items,
      };

      const res = await fetch('/api/bookings/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not initialize payment.');
      }

      currentPaymentSession = {
        ...data,
        bookerName: payload.bookerName,
        bookerEmail: payload.bookerEmail,
        bookerPhone: payload.bookerPhone,
      };

      document.getElementById('pay-booking-id').textContent = data.bookingId;
      document.getElementById('pay-amount-display').textContent = `₹${data.totalAmount.toLocaleString('en-IN')}`;
      document.getElementById('pay-qr-img').src = data.upi.qrDataUrl;
      document.getElementById('download-qr-btn').href = data.upi.qrDataUrl;
      document.getElementById('download-qr-btn').download = `Malgudi-Pay-${data.bookingId}.png`;
      document.getElementById('pay-owner-name').textContent = data.upi.ownerName;
      document.getElementById('pay-upi-id').textContent = data.upi.upiId;

      document.getElementById('step-select').classList.add('hidden');
      document.getElementById('step-payment').classList.remove('hidden');
      startPaymentTimer(new Date(data.expiresAt).getTime());

      // Auto-open Razorpay Checkout modal immediately on checkout
      if (razorpayKeyId && typeof window.Razorpay !== 'undefined') {
        openRazorpayCheckout();
      }
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      btn.textContent = 'Pay & Get Instant E-Ticket →';
    }
  });

  function startPaymentTimer(expiresMs) {
    if (payTimerInterval) clearInterval(payTimerInterval);
    const timerEl = document.getElementById('pay-timer');
    function tick() {
      const rem = Math.max(0, expiresMs - Date.now());
      const mins = Math.floor(rem / 60000);
      const secs = Math.floor((rem % 60000) / 1000);
      timerEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      if (rem === 0) {
        clearInterval(payTimerInterval);
        showAlert('Payment window expired. Please refresh and start a new booking.');
      }
    }
    tick();
    payTimerInterval = setInterval(tick, 1000);
  }

  document.getElementById('copy-upi-btn').addEventListener('click', async () => {
    const upi = document.getElementById('pay-upi-id').textContent;
    await navigator.clipboard.writeText(upi);
    const btn = document.getElementById('copy-upi-btn');
    btn.textContent = 'Copied!';
    setTimeout(() => (btn.textContent = 'Copy'), 1800);
  });

  // Screenshot file preview + Clipboard Paste (Ctrl+V)
  const screenshotInput = document.getElementById('screenshotInput');
  const previewImg = document.getElementById('screenshot-preview');
  const uploadLabel = document.getElementById('upload-label');

  function handleScreenshotFile(file, labelPrefix = 'Selected') {
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) {
      showAlert('Screenshot must be under 3 MB.');
      screenshotInput.value = '';
      return;
    }
    uploadLabel.textContent = `${labelPrefix}: ${file.name || 'pasted-screenshot.png'}`;
    const reader = new FileReader();
    reader.onload = (ev) => {
      previewImg.src = ev.target.result;
      previewImg.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  }

  screenshotInput.addEventListener('change', () => {
    handleScreenshotFile(screenshotInput.files[0], 'Selected');
  });

  document.addEventListener('paste', (e) => {
    const paymentStep = document.getElementById('step-payment');
    if (!paymentStep || paymentStep.classList.contains('hidden')) return;
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          const dt = new DataTransfer();
          dt.items.add(file);
          screenshotInput.files = dt.files;
          handleScreenshotFile(file, 'Pasted');
          break;
        }
      }
    }
  });

  function showIssuedTicketOnPage(verifyData) {
    if (payTimerInterval) clearInterval(payTimerInterval);
    document.getElementById('step-payment').classList.add('hidden');
    document.getElementById('step-pending').classList.add('hidden');
    document.getElementById('step-ticket-issued').classList.remove('hidden');

    document.getElementById('it-name').textContent = currentPaymentSession.bookerName;
    document.getElementById('it-phone').textContent = `+91 ${currentPaymentSession.bookerPhone} • ${currentPaymentSession.bookerEmail}`;
    document.getElementById('it-id').textContent = verifyData.bookingId || currentPaymentSession.bookingId;
    document.getElementById('it-guests').textContent = `${currentPaymentSession.totalGuests} Guest${currentPaymentSession.totalGuests > 1 ? 's' : ''}`;
    document.getElementById('it-payid').textContent = verifyData.razorpay_payment_id || 'Verified';
    document.getElementById('it-amount').textContent = `₹${Number(currentPaymentSession.totalAmount).toLocaleString('en-IN')}`;
    document.getElementById('it-qr').src = verifyData.ticketQrDataUrl || '';
    document.getElementById('it-items').innerHTML = (currentPaymentSession.items || [])
      .map(
        (i) =>
          `<div style="display:flex;justify-content:space-between;font-size:0.9rem;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.08);"><span>${i.name} × ${i.qty}</span><span style="color:var(--gold);">₹${(i.unitPrice * i.qty).toLocaleString('en-IN')}</span></div>`
      )
      .join('');

    const fullLink =
      verifyData.ticketUrl ||
      `/ticket.html?id=${encodeURIComponent(currentPaymentSession.bookingId)}&phone=${encodeURIComponent(currentPaymentSession.bookerPhone)}`;
    document.getElementById('it-full-link').href = fullLink;

    if (verifyData.whatsappUrl) {
      document.getElementById('it-wa-btn').href = verifyData.whatsappUrl;
      window.open(verifyData.whatsappUrl, '_blank');
    }
  }

  // Razorpay Standard Checkout Handler
  async function openRazorpayCheckout() {
    clearAlert();
    if (!currentPaymentSession) return;
    if (typeof window.Razorpay === 'undefined') {
      return showAlert('Razorpay Checkout script failed to load. Please check your internet connection.');
    }
    if (!razorpayKeyId) {
      return showAlert('Razorpay Key ID is not configured on the server.');
    }

    const rzpBtn = document.getElementById('razorpay-pay-btn');
    rzpBtn.disabled = true;
    rzpBtn.textContent = 'Opening Razorpay...';

    try {
      const orderRes = await fetch('/api/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: Math.round(Number(currentPaymentSession.totalAmount) * 100),
          currency: 'INR',
          receipt: currentPaymentSession.bookingId,
          bookingId: currentPaymentSession.bookingId,
        }),
      });
      const orderData = await orderRes.json();
      if (!orderRes.ok) {
        throw new Error(orderData.error || 'Could not create Razorpay order.');
      }

      const options = {
        key: razorpayKeyId,
        amount: orderData.amount,
        currency: orderData.currency,
        name: 'Malgudi Events',
        description: `New Year 2027 Passes (${currentPaymentSession.bookingId})`,
        order_id: orderData.order_id,
        prefill: {
          name: currentPaymentSession.bookerName || '',
          email: currentPaymentSession.bookerEmail || '',
          contact: currentPaymentSession.bookerPhone || '',
        },
        theme: { color: '#f5c542' },
        modal: {
          ondismiss: () => {
            showAlert('Payment cancelled. You can click "Pay Now with Razorpay" to retry or pay via UPI QR.');
            rzpBtn.disabled = false;
            rzpBtn.textContent = '💳 Pay Now with Razorpay';
          },
        },
        handler: async (response) => {
          try {
            rzpBtn.textContent = 'Verifying Payment & Unlocking Ticket...';
            const verifyRes = await fetch('/api/verify-payment', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
                bookingId: currentPaymentSession.bookingId,
              }),
            });
            const verifyData = await verifyRes.json();
            if (!verifyRes.ok || !verifyData.verified) {
              throw new Error(verifyData.error || 'Payment signature verification failed.');
            }
            showIssuedTicketOnPage(verifyData);
          } catch (verErr) {
            showAlert(verErr.message);
            rzpBtn.disabled = false;
            rzpBtn.textContent = '💳 Pay Now with Razorpay';
          }
        },
      };

      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', (resp) => {
        showAlert(`Payment failed: ${resp.error?.description || 'Transaction declined.'}`);
        rzpBtn.disabled = false;
        rzpBtn.textContent = '💳 Pay Now with Razorpay';
      });
      rzp.open();
    } catch (err) {
      showAlert(err.message);
      rzpBtn.disabled = false;
      rzpBtn.textContent = '💳 Pay Now with Razorpay';
    }
  }

  document.getElementById('razorpay-pay-btn').addEventListener('click', openRazorpayCheckout);

  // Step 2 Submit -> Upload Screenshot -> Notify Owner WhatsApp for 1-click ticket generation
  document.getElementById('proof-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    if (!currentPaymentSession) return;

    const btn = document.getElementById('submit-proof-btn');
    btn.disabled = true;
    btn.textContent = 'Sending to Owner WhatsApp...';

    try {
      const formData = new FormData();
      formData.append('paymentToken', currentPaymentSession.paymentToken);
      formData.append('screenshot', screenshotInput.files[0]);

      const res = await fetch(`/api/bookings/${currentPaymentSession.bookingId}/submit-proof`, {
        method: 'POST',
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to submit payment proof.');
      }

      if (payTimerInterval) clearInterval(payTimerInterval);
      screenshotInput.disabled = true; // Lock screenshot once submitted
      document.getElementById('step-payment').classList.add('hidden');
      document.getElementById('step-pending').classList.remove('hidden');
      document.getElementById('pending-booking-id').textContent = data.bookingId;
      document.getElementById('track-ticket-link').href =
        data.ticketUrl || `/ticket.html?id=${encodeURIComponent(data.bookingId)}&phone=${encodeURIComponent(currentPaymentSession.bookerPhone)}`;

      if (data.ownerWhatsappUrl) {
        document.getElementById('pending-wa-link').href = data.ownerWhatsappUrl;
        window.open(data.ownerWhatsappUrl, '_blank');
      }
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      btn.textContent = 'Payment Done • Notify Owner on WhatsApp ✓';
    }
  });

  loadTiers();
})();
