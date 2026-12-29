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
  let appliedCoupon = null;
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

  const DEFAULT_TIERS = [
    { id: 'stag', name: 'Stag Entry', subtitle: 'Single Person Entry • Food & DJ Access', price: 1499, guestsPerUnit: 1, badge: 'POPULAR' },
    { id: 'couple', name: 'Couple Pass', subtitle: 'Entry For Two • Games, Live Show & Dinner', price: 2499, guestsPerUnit: 2, badge: 'BEST VALUE' },
    { id: 'vip_couple', name: 'VIP Couple Pass', subtitle: 'Priority Zone For Two • Premium Hospitality', price: 3499, guestsPerUnit: 2, badge: 'VIP' },
    { id: 'kids', name: 'Kids Entry', subtitle: 'Children Entry • Games & Entertainment', price: 599, guestsPerUnit: 1, badge: 'KIDS' },
    { id: 'group5', name: 'Group of 5 Pass', subtitle: 'Squad Entry For Five • Celebration Bundle', price: 6499, guestsPerUnit: 5, badge: 'SQUAD' },
  ];

  async function loadTiers() {
    try {
      const res = await fetch('/api/event-info');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      tiers = data.tiers && data.tiers.length ? data.tiers : DEFAULT_TIERS;
      razorpayKeyId = data.razorpayKeyId || '';
    } catch (err) {
      console.warn('Using fallback tiers:', err);
      tiers = DEFAULT_TIERS;
    }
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

  // Step 1 Submit -> Initialize booking & immediately open Razorpay Checkout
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
    btn.textContent = 'Opening Razorpay Checkout...';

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
        throw new Error(data.error || 'Could not initialize booking.');
      }

      currentPaymentSession = {
        ...data,
        bookerName: payload.bookerName,
        bookerEmail: payload.bookerEmail,
        bookerPhone: payload.bookerPhone,
      };

      document.getElementById('pay-booking-id').textContent = data.bookingId;
      document.getElementById('pay-amount-display').textContent = `₹${data.totalAmount.toLocaleString('en-IN')}`;

      document.getElementById('step-select').classList.add('hidden');
      document.getElementById('step-payment').classList.remove('hidden');
      startPaymentTimer(new Date(data.expiresAt).getTime());

      await openRazorpayCheckout();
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

  async function openRazorpayCheckout() {
    clearAlert();
    if (!currentPaymentSession) return;
    if (typeof window.Razorpay === 'undefined') {
      return showAlert('Razorpay Checkout script failed to load. Please refresh and try again.');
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
        config: {
          display: {
            blocks: {
              upi: {
                name: 'Pay via UPI (PhonePe / GPay / Paytm)',
                instruments: [{ method: 'upi' }],
              },
            },
            sequence: ['block.upi', 'block.card', 'block.netbanking', 'block.wallet'],
            preferences: { show_default_blocks: true },
          },
        },
        theme: { color: '#f5c542' },
        modal: {
          ondismiss: () => {
            showAlert('Payment cancelled. Click "Pay Now with Razorpay" to retry.');
            rzpBtn.disabled = false;
            rzpBtn.textContent = '💳 Pay Now with Razorpay';
          },
        },
        handler: async (response) => {
          try {
            rzpBtn.textContent = 'Verifying Payment & Generating Ticket...';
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

            if (payTimerInterval) clearInterval(payTimerInterval);
            if (verifyData.whatsappUrl) {
              window.open(verifyData.whatsappUrl, '_blank');
            }
            window.location.href = `/payment-success.html?id=${encodeURIComponent(verifyData.bookingId)}&phone=${encodeURIComponent(currentPaymentSession.bookerPhone)}`;
          } catch (verErr) {
            window.location.href = `/payment-failed.html?reason=${encodeURIComponent(verErr.message)}&id=${encodeURIComponent(currentPaymentSession.bookingId)}`;
          }
        },
      };

      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', (resp) => {
        const msg = resp.error?.description || 'Transaction declined.';
        window.location.href = `/payment-failed.html?reason=${encodeURIComponent(msg)}&id=${encodeURIComponent(currentPaymentSession.bookingId)}`;
      });
      rzp.open();
    } catch (err) {
      showAlert(err.message);
      rzpBtn.disabled = false;
      rzpBtn.textContent = '💳 Pay Now with Razorpay';
    }
  }

  document.getElementById('razorpay-pay-btn').addEventListener('click', openRazorpayCheckout);

  loadTiers();
})();
