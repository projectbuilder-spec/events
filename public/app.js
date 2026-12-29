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
  let phonepeEnabled = false;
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
    { id: 'stag', name: 'Stag Entry', subtitle: 'Single Person Entry • Food & DJ Access', price: 1499, guestsPerUnit: 1, badge: 'POPULAR', remaining: 300 },
    { id: 'couple', name: 'Couple Pass', subtitle: 'Entry For Two • Games, Live Show & Dinner', price: 2499, guestsPerUnit: 2, badge: 'BEST VALUE', remaining: 200 },
    { id: 'vip_couple', name: 'VIP Couple Pass', subtitle: 'Priority Zone For Two • Premium Hospitality', price: 3499, guestsPerUnit: 2, badge: 'VIP', remaining: 100 },
    { id: 'kids', name: 'Kids Entry', subtitle: 'Children Entry • Games & Entertainment', price: 599, guestsPerUnit: 1, badge: 'KIDS', remaining: 150 },
    { id: 'group5', name: 'Group of 5 Pass', subtitle: 'Squad Entry For Five • Celebration Bundle', price: 6499, guestsPerUnit: 5, badge: 'SQUAD', remaining: 80 },
    { id: 'test_1rs', name: 'Payment Test Pass (₹1)', subtitle: 'Live ₹1 UPI / PhonePe Verification Test Pass', price: 1, guestsPerUnit: 1, badge: 'TEST ₹1', remaining: 100 },
  ];

  async function loadTiers() {
    try {
      const res = await fetch('/api/event-info');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      tiers = data.tiers && data.tiers.length ? data.tiers : DEFAULT_TIERS;
      phonepeEnabled = Boolean(data.phonepeEnabled);
      if (data.eventName) document.getElementById('hero-title').textContent = data.eventName;
      if (data.venue) {
        document.getElementById('hero-venue').textContent = data.venue;
        document.getElementById('meta-venue').textContent = data.venue;
      }
      if (data.dateLabel) document.getElementById('meta-date').textContent = data.dateLabel;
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
      const soldOut = tier.remaining !== undefined && tier.remaining <= 0;
      const card = document.createElement('div');
      card.className = `tier-card ${qty > 0 ? 'selected' : ''}`;
      card.innerHTML = `
        <div>
          <span class="tier-badge">${tier.badge}</span>
          <div class="tier-name">${tier.name}</div>
          <div class="tier-sub">${tier.subtitle}${tier.remaining !== undefined ? ` • ${soldOut ? 'Sold Out' : `${tier.remaining} left`}` : ''}</div>
        </div>
        <div class="tier-right">
          <div class="tier-price">₹${Number(tier.price).toLocaleString('en-IN')}</div>
          <div class="qty-control">
            <button type="button" class="qty-btn" data-action="dec" data-id="${tier.id}" ${soldOut ? 'disabled' : ''}>−</button>
            <span class="qty-val">${qty}</span>
            <button type="button" class="qty-btn" data-action="inc" data-id="${tier.id}" ${soldOut ? 'disabled' : ''}>+</button>
          </div>
        </div>
      `;
      container.appendChild(card);
    }

    container.querySelectorAll('.qty-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        const tier = tiers.find((t) => t.id === id);
        const maxQty = tier && tier.remaining !== undefined ? Math.min(20, tier.remaining) : 20;
        if (action === 'inc' && quantities[id] < maxQty) quantities[id]++;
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

  // Step 1 Submit -> Initialize booking & show PhonePe + Pay by any UPI app + Bank Transfer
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
    btn.textContent = 'Preparing Payment Options...';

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
      // Default to open-amount P2P QR if PhonePe Merchant PG is not enabled (avoids NPCI "payment is not permitted" on personal VPAs)
      const initialQr = data.phonepeEnabled ? data.upi.qrDataUrl : (data.upi.openAmountQrDataUrl || data.upi.qrDataUrl);
      document.getElementById('upi-qr-img').src = initialQr;
      document.getElementById('download-qr-btn').href = initialQr;
      document.getElementById('upi-id-label').textContent = data.upi.upiId;
      let usingOpenQr = !data.phonepeEnabled;
      document.getElementById('toggle-qr-mode-btn').textContent = usingOpenQr
        ? 'Switch to Exact-Amount QR'
        : 'Switch to Open-Amount QR (If App Blocks Fixed Amount)';
      document.getElementById('toggle-qr-mode-btn').onclick = () => {
        usingOpenQr = !usingOpenQr;
        const nextSrc = usingOpenQr ? (data.upi.openAmountQrDataUrl || data.upi.qrDataUrl) : data.upi.qrDataUrl;
        document.getElementById('upi-qr-img').src = nextSrc;
        document.getElementById('download-qr-btn').href = nextSrc;
        document.getElementById('toggle-qr-mode-btn').textContent = usingOpenQr
          ? 'Switch to Exact-Amount QR'
          : 'Switch to Open-Amount QR (If App Blocks Fixed Amount)';
      };

      const isAndroid = /Android/i.test(navigator.userAgent);
      const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const isMobile = isAndroid || isIOS;

      const anyBtn = document.getElementById('btn-upi-any');
      const ppBtn = document.getElementById('btn-upi-phonepe');
      const gpBtn = document.getElementById('btn-upi-gpay');
      const ptBtn = document.getElementById('btn-upi-paytm');

      // When Merchant PG is NOT active, launching upi://pay with P2P VPA triggers NPCI "Payment is not permitted".
      // Instead, copy the UPI ID automatically and launch the app's home screen directly on mobile.
      if (data.phonepeEnabled) {
        anyBtn.href = data.upi.upiUri;
        ppBtn.href = isAndroid ? data.upi.phonepeAndroidIntent : data.upi.phonepeUri;
        gpBtn.href = isAndroid ? data.upi.gpayAndroidIntent : (isIOS ? (data.upi.gpayIosUri || data.upi.gpayUri) : data.upi.gpayUri);
        ptBtn.href = isAndroid ? data.upi.paytmAndroidIntent : data.upi.paytmUri;
      } else {
        anyBtn.href = data.upi.openAmountUpiUri || data.upi.upiUri;
        ppBtn.href = isAndroid ? 'intent://#Intent;package=com.phonepe.app;end' : 'phonepe://';
        gpBtn.href = isAndroid ? 'intent://#Intent;package=com.google.android.apps.nbu.paisa.user;end' : 'gpay://';
        ptBtn.href = isAndroid ? 'intent://#Intent;package=net.one97.paytm;end' : 'paytmmp://';
      }

      [
        { el: anyBtn, name: 'UPI App' },
        { el: ppBtn, name: 'PhonePe' },
        { el: gpBtn, name: 'Google Pay' },
        { el: ptBtn, name: 'Paytm' },
      ].forEach(({ el, name }) => {
        el.onclick = async (ev) => {
          try {
            await navigator.clipboard.writeText(data.upi.upiId);
          } catch {}
          if (!isMobile) {
            ev.preventDefault();
            const qrEl = document.getElementById('upi-qr-img');
            qrEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            showAlert(`UPI ID ${data.upi.upiId} copied! On Desktop, scan the QR code below with ${name} — or open this page on your phone to launch ${name} directly.`, false);
          } else if (!data.phonepeEnabled) {
            showAlert(`Copied ${data.upi.upiId}! Opening ${name} — paste the UPI ID and pay ₹${data.totalAmount}, then enter the 12-digit UTR below.`, false);
          }
        };
      });

      if (data.bankDetails) {
        document.getElementById('bank-upi').textContent = data.bankDetails.upiId;
        document.getElementById('bank-acc').textContent = data.bankDetails.accountNumber;
        document.getElementById('bank-ifsc').textContent = data.bankDetails.ifsc;
        document.getElementById('bank-name').textContent = data.bankDetails.accountName;
      }

      if (data.phonepeEnabled || phonepeEnabled) {
        document.getElementById('phonepe-pg-box').classList.remove('hidden');
      }

      document.getElementById('step-select').classList.add('hidden');
      document.getElementById('step-payment').classList.remove('hidden');
      startPaymentTimer(new Date(data.expiresAt).getTime());
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      btn.textContent = 'Proceed to Pay & Get E-Ticket →';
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

  // PhonePe Gateway v2 Checkout Redirect
  document.getElementById('phonepe-pay-btn').addEventListener('click', async () => {
    clearAlert();
    if (!currentPaymentSession) return;
    const btn = document.getElementById('phonepe-pay-btn');
    btn.disabled = true;
    btn.textContent = 'Connecting to PhonePe Gateway...';

    try {
      const res = await fetch('/api/phonepe/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingId: currentPaymentSession.bookingId }),
      });
      const data = await res.json();
      if (!res.ok || !data.redirectUrl) {
        throw new Error(data.error || 'Could not initiate PhonePe payment.');
      }
      window.location.href = data.redirectUrl;
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      btn.textContent = '⚡ Pay Instantly via PhonePe Gateway (Any UPI / QR / Cards)';
    }
  });

  // Copy buttons for UPI ID / Account / IFSC
  document.querySelectorAll('.copy-pill').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const val = btn.dataset.copy;
      try {
        await navigator.clipboard.writeText(val);
        const old = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = old; }, 1500);
      } catch {
        alert(`Copy: ${val}`);
      }
    });
  });

  // Direct UPI / Bank UTR + Screenshot Proof Submission
  document.getElementById('proof-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    if (!currentPaymentSession) return;

    const btn = document.getElementById('submit-proof-btn');
    btn.disabled = true;
    btn.textContent = 'Submitting Payment Reference...';

    try {
      const fd = new FormData();
      fd.append('utrNumber', document.getElementById('utrNumber').value.trim());
      fd.append('paymentToken', currentPaymentSession.paymentToken);
      const fileInput = document.getElementById('screenshotInput');
      if (fileInput.files && fileInput.files[0]) {
        fd.append('screenshot', fileInput.files[0]);
      }

      const res = await fetch(`/api/bookings/${encodeURIComponent(currentPaymentSession.bookingId)}/submit-proof`, {
        method: 'POST',
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not submit payment proof.');
      }

      if (payTimerInterval) clearInterval(payTimerInterval);
      window.location.href = `/ticket.html?id=${encodeURIComponent(currentPaymentSession.bookingId)}&phone=${encodeURIComponent(currentPaymentSession.bookerPhone)}`;
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      btn.textContent = 'Submit Payment Reference & Unlock Ticket →';
    }
  });

  loadTiers();
})();
