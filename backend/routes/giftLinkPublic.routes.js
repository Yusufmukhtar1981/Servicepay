const express = require("express");
const giftLinkService = require("../services/giftLink.service");

const router = express.Router();

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatNaira(amount) {
  const num = Number(amount || 0);
  return `₦${num.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

function statusBadgeConfig(campaignStatus, giftStatus) {
  const key = String(campaignStatus || giftStatus || "ACTIVE").toUpperCase();
  switch (key) {
    case "COMPLETED":
    case "CLAIMED":
      return { label: "Completed", bg: "#DCFCE7", fg: "#166534" };
    case "EXPIRED":
    case "REFUNDED":
      return { label: "Expired", bg: "#FEF3C7", fg: "#92400E" };
    case "CANCELLED":
      return { label: "Cancelled", bg: "#FEE2E2", fg: "#991B1B" };
    default:
      return { label: "Active", bg: "#ECFDF5", fg: "#0F3D2E" };
  }
}

const CLAIM_CLIENT_JS = `(function () {
  'use strict';

  function initGiftClaimApp() {
    var root = document.getElementById('giftClaimApp');
    if (!root || root.getAttribute('data-initialized') === '1') return;
    root.setAttribute('data-initialized', '1');

    var GIFT_TOKEN = root.getAttribute('data-gift-token') || '';
    var GIFT_REF = root.getAttribute('data-gift-reference') || '';
    var GIFT_AMOUNT = root.getAttribute('data-gift-amount') || '';
    var STORAGE_KEY = 'servicepay_pending_gift_claim_v2';
    var SESSION_AUTH_KEY = 'servicepay_gift_claim_auth_v2';

    var authToken = '';
    var currentUser = null;
    var claimKey = 'web-claim-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);

    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
        token: GIFT_TOKEN,
        reference: GIFT_REF,
        amount: GIFT_AMOUNT,
        savedAt: Date.now()
      }));
    } catch (_) {}

    function byId(id) {
      return document.getElementById(id);
    }

    function showAlert(msg, ok) {
      var el = byId('alertBox');
      if (!el) return;
      el.textContent = msg;
      el.className = 'alert ' + (ok ? 'ok' : 'err');
    }

    function clearAlert() {
      var el = byId('alertBox');
      if (!el) return;
      el.textContent = '';
      el.className = 'alert';
    }

    function switchMode(mode) {
      var loginForm = byId('loginForm');
      var registerForm = byId('registerForm');
      var tabLogin = byId('tabLogin');
      var tabRegister = byId('tabRegister');
      if (!loginForm || !registerForm || !tabLogin || !tabRegister) return;
      var isLogin = mode === 'login';
      loginForm.classList.toggle('hidden', !isLogin);
      registerForm.classList.toggle('hidden', isLogin);
      tabLogin.classList.toggle('active', isLogin);
      tabRegister.classList.toggle('active', !isLogin);
      tabLogin.setAttribute('aria-selected', isLogin ? 'true' : 'false');
      tabRegister.setAttribute('aria-selected', isLogin ? 'false' : 'true');
      clearAlert();
    }

    function normalizePhone(raw) {
      var digits = String(raw || '').replace(/\\D+/g, '');
      if (digits.length === 13 && digits.indexOf('234') === 0) {
        return '0' + digits.slice(3);
      }
      return digits;
    }

    function formatMoney(n) {
      var num = Number(n || 0);
      return '₦' + num.toLocaleString('en-NG', { maximumFractionDigits: 2 });
    }

    function saveSessionAuth() {
      try {
        sessionStorage.setItem(SESSION_AUTH_KEY, JSON.stringify({
          token: authToken,
          user: currentUser,
          giftToken: GIFT_TOKEN,
          savedAt: Date.now()
        }));
      } catch (_) {}
    }

    function clearSessionAuth() {
      authToken = '';
      currentUser = null;
      try { sessionStorage.removeItem(SESSION_AUTH_KEY); } catch (_) {}
    }

    function showReadyToClaim() {
      var authSection = byId('authSection');
      var confirmSection = byId('confirmClaimSection');
      if (authSection) authSection.classList.add('hidden');
      if (confirmSection) confirmSection.classList.remove('hidden');
      var accountEl = byId('signedInAccountLabel');
      if (accountEl) {
        var displayName = (currentUser && (currentUser.fullName || currentUser.name)) || 'ServicePay Account';
        var displayPhone = (currentUser && currentUser.phone) ? ' (' + currentUser.phone + ')' : '';
        accountEl.textContent = displayName + displayPhone;
      }
    }

    async function handleLogin(e) {
      e.preventDefault();
      var idInput = byId('loginIdentifier');
      var pwInput = byId('loginPassword');
      var btn = byId('loginBtn');
      var rawId = (idInput ? idInput.value : '').trim();
      var password = pwInput ? pwInput.value : '';

      if (!rawId || !password) {
        showAlert('Please enter your registered phone number or email and your password/passcode.', false);
        return;
      }

      var isEmail = rawId.indexOf('@') !== -1;
      var body;
      if (isEmail) {
        body = { email: rawId.toLowerCase(), identifier: rawId.toLowerCase(), password: password };
      } else {
        var cleanPhone = normalizePhone(rawId);
        if (!/^\\d{11}$/.test(cleanPhone)) {
          showAlert('Please enter a valid 11-digit Nigerian phone number (e.g. 08012345678) or email address.', false);
          return;
        }
        body = { phone: cleanPhone, identifier: cleanPhone, password: password };
      }

      if (btn) btn.disabled = true;
      showAlert('Signing you in to claim Gift ' + GIFT_REF + '...', true);
      try {
        var res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(body)
        });
        var json = await res.json().catch(function () { return {}; });
        var tok = json.token || (json.data && json.data.token) || '';
        if (!res.ok || !tok) {
          showAlert(json.message || 'Sign in failed. Please check your phone/email and password.', false);
          return;
        }
        authToken = tok;
        currentUser = json.user || (json.data && json.data.user) || null;
        saveSessionAuth();
        showReadyToClaim();
        showAlert('Signed in! Tap Claim below to credit your ServicePay wallet immediately.', true);
      } catch (_) {
        showAlert('Network error while signing in. Please try again.', false);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function handleRegister(e) {
      e.preventDefault();
      var btn = byId('regBtn');
      var fullName = (byId('regName').value || '').trim();
      var cleanPhone = normalizePhone(byId('regPhone').value);
      var email = (byId('regEmail').value || '').trim().toLowerCase();
      var password = byId('regPassword').value || '';
      var confirmPassword = byId('regConfirmPassword').value || '';
      var state = (byId('regState').value || '').trim();
      var localGovernment = (byId('regLga').value || '').trim();
      var acceptTerms = byId('regTerms').checked;
      var pin = byId('regPin').value || '';
      var confirmPin = byId('regConfirmPin').value || '';

      if (fullName.length < 2) {
        showAlert('Please enter your full name.', false);
        return;
      }
      if (!/^\\d{11}$/.test(cleanPhone)) {
        showAlert('Please enter a valid 11-digit Nigerian phone number (e.g. 08012345678).', false);
        return;
      }
      if (!email || email.indexOf('@') === -1) {
        showAlert('Please enter a valid email address.', false);
        return;
      }
      if (!/^\\d{6}$/.test(password)) {
        showAlert('Please create a 6-digit numeric account passcode.', false);
        return;
      }
      if (password !== confirmPassword) {
        showAlert('Your 6-digit passcodes do not match.', false);
        return;
      }
      if (!/^\\d{4}$/.test(pin)) {
        showAlert('Please create a 4-digit numeric Transaction PIN.', false);
        return;
      }
      if (pin !== confirmPin) {
        showAlert('Your Transaction PINs do not match.', false);
        return;
      }
      if (!state || !localGovernment) {
        showAlert('Please enter your State and Local Government Area.', false);
        return;
      }
      if (!acceptTerms) {
        showAlert('Please accept the ServicePay Terms and Privacy Policy to continue.', false);
        return;
      }

      if (btn) btn.disabled = true;
      showAlert('Creating your ServicePay account for Gift ' + GIFT_REF + '...', true);
      try {
        var payload = {
          fullName: fullName,
          phone: cleanPhone,
          email: email,
          password: password,
          confirmPassword: confirmPassword,
          passcode: password,
          registrationMode: 'PASSCODE_V2',
          transactionPin: pin,
          confirmTransactionPin: confirmPin,
          state: state,
          lga: localGovernment,
          localGovernment: localGovernment,
          acceptTerms: true
        };
        var res = await fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(payload)
        });
        var json = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          showAlert(json.message || 'Registration failed. Please check your details and try again.', false);
          return;
        }

        authToken = json.token || (json.data && json.data.token) || '';
        currentUser = json.user || (json.data && json.data.user) || { fullName: fullName, phone: cleanPhone };

        if (!authToken) {
          var loginRes = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ email: email, identifier: email, password: password })
          });
          var loginJson = await loginRes.json().catch(function () { return {}; });
          authToken = loginJson.token || (loginJson.data && loginJson.data.token) || '';
          currentUser = loginJson.user || (loginJson.data && loginJson.data.user) || currentUser;
        }

        if (!authToken) {
          showAlert('Account created! Please sign in below to finish claiming Gift ' + GIFT_REF + '.', true);
          switchMode('login');
          if (byId('loginIdentifier')) byId('loginIdentifier').value = cleanPhone;
          return;
        }

        saveSessionAuth();
        showReadyToClaim();
        showAlert('Account created! Tap Claim below to credit your ServicePay wallet.', true);
      } catch (_) {
        showAlert('Network error during registration. Please try again.', false);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function handleClaim() {
      if (!authToken) {
        showAlert('Please sign in or register first to claim this Cash Gift.', false);
        return;
      }
      var btn = byId('claimBtn');
      if (btn) btn.disabled = true;
      showAlert('Crediting your ServicePay wallet...', true);
      try {
        var res = await fetch('/api/cash-gifts/links/' + encodeURIComponent(GIFT_TOKEN) + '/claim', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': 'Bearer ' + authToken,
            'Idempotency-Key': claimKey
          },
          body: JSON.stringify({ claimIdempotencyKey: claimKey })
        });
        var json = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          showAlert(json.message || 'Unable to claim Gift Link.', false);
          return;
        }
        var confirmSection = byId('confirmClaimSection');
        var claimedSection = byId('claimedSection');
        if (confirmSection) confirmSection.classList.add('hidden');
        if (claimedSection) claimedSection.classList.remove('hidden');
        var bal = json && json.data && typeof json.data.recipientWalletBalance === 'number'
          ? ' Your new ServicePay wallet balance is ' + formatMoney(json.data.recipientWalletBalance) + '.'
          : '';
        var summary = byId('claimedSummary');
        if (summary) {
          summary.textContent = (json.message || 'Your ServicePay wallet has been credited!') + bal + ' Reference: ' + GIFT_REF + '.';
        }
        var badgeEl = byId('giftStatusBadge');
        if (badgeEl) {
          badgeEl.textContent = 'Claimed';
          badgeEl.style.background = '#DCFCE7';
          badgeEl.style.color = '#166534';
        }
        try {
          sessionStorage.removeItem(STORAGE_KEY);
          sessionStorage.removeItem(SESSION_AUTH_KEY);
        } catch (_) {}
        showAlert('Cash Gift claimed successfully!', true);
      } catch (_) {
        showAlert('Network error while claiming gift. Your previous request key is preserved — please retry safely.', false);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    // Bind all event listeners (100% CSP-compliant, no inline handlers)
    var tabLogin = byId('tabLogin');
    var tabRegister = byId('tabRegister');
    var loginForm = byId('loginForm');
    var registerForm = byId('registerForm');
    var claimBtn = byId('claimBtn');
    var backToAuthBtn = byId('backToAuthBtn');

    if (tabLogin) tabLogin.addEventListener('click', function () { switchMode('login'); });
    if (tabRegister) tabRegister.addEventListener('click', function () { switchMode('register'); });
    if (loginForm) loginForm.addEventListener('submit', handleLogin);
    if (registerForm) registerForm.addEventListener('submit', handleRegister);
    if (claimBtn) claimBtn.addEventListener('click', handleClaim);
    if (backToAuthBtn) {
      backToAuthBtn.addEventListener('click', function () {
        clearSessionAuth();
        var confirmSection = byId('confirmClaimSection');
        var authSection = byId('authSection');
        if (confirmSection) confirmSection.classList.add('hidden');
        if (authSection) authSection.classList.remove('hidden');
        clearAlert();
      });
    }

    // Restore authenticated session automatically if user reloaded on this Gift Link
    try {
      var saved = JSON.parse(sessionStorage.getItem(SESSION_AUTH_KEY) || 'null');
      if (saved && saved.token && saved.giftToken === GIFT_TOKEN) {
        authToken = saved.token;
        currentUser = saved.user || null;
        showReadyToClaim();
      }
    } catch (_) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initGiftClaimApp);
  } else {
    initGiftClaimApp();
  }
})();
`;

function renderGiftHtml({ gift, token, notFoundMessage }) {
  const safeToken = escapeHtml(token || "");
  if (!gift) {
    const msg = escapeHtml(
      notFoundMessage || "This ServicePay Gift Link is invalid or could not be found."
    );
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>ServicePay Gift Link</title>
  <style>
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#F3F8F5;color:#102A22;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px}
    .card{max-width:440px;width:100%;background:#fff;border-radius:24px;padding:32px;border:1px solid #D1E7DD;text-align:center;box-shadow:0 16px 40px rgba(15,61,46,.08)}
    .brand{display:inline-block;background:#0F3D2E;color:#fff;font-weight:800;font-size:13px;letter-spacing:.08em;padding:6px 14px;border-radius:999px;margin-bottom:18px}
    h1{margin:0 0 10px;font-size:22px;color:#0F3D2E}
    p{margin:0 0 22px;color:#4B6359;line-height:1.5;font-size:15px}
    a.btn{display:inline-block;background:#16A34A;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:12px}
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">SERVICEPAY GIFT LINK</div>
    <h1>Gift Link Unavailable</h1>
    <p>${msg}</p>
    <a class="btn" href="https://servicepay.ng">Open ServicePay</a>
  </div>
</body>
</html>`;
  }

  const badge = statusBadgeConfig(gift.campaignStatus, gift.giftStatus);
  const perPersonAmount = gift.amountPerPerson ?? gift.amount;
  const amountText = formatNaira(perPersonAmount);
  const senderName = escapeHtml(gift.senderName);
  const recipientName = escapeHtml(gift.intendedRecipientName || "");
  const occasion = escapeHtml(gift.occasion);
  const message = escapeHtml(gift.description || gift.message || "");
  const reference = escapeHtml(gift.reference);
  const isCampaign = Boolean(gift.isCampaign || Number(gift.maxRecipients || 1) > 1);
  const remainingRecipients = Number(gift.remainingRecipients ?? 0);
  const maxRecipients = Number(gift.maxRecipients ?? 1);
  const expiresText = gift.expiresAt
    ? escapeHtml(new Date(gift.expiresAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" }))
    : "";
  const phoneHint = gift.intendedRecipientPhoneHint
    ? escapeHtml(gift.intendedRecipientPhoneHint)
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${senderName} sent ${recipientName ? recipientName : "you"} a ${escapeHtml(amountText)} ServicePay Cash Gift</title>
  <meta property="og:title" content="${senderName} sent ${recipientName ? recipientName : "you"} a ${escapeHtml(amountText)} ServicePay Cash Gift!" />
  <meta property="og:description" content="${occasion}${message ? ` — ${message}` : " — Claim your gift directly to your ServicePay wallet."}" />
  <meta property="og:type" content="website" />
  <style>
    *{box-sizing:border-box}
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:linear-gradient(180deg,#0F3D2E 0%,#14533D 34%,#F3F8F5 34%);color:#102A22;min-height:100vh;padding:24px 16px 48px}
    .wrap{max-width:480px;margin:0 auto}
    .top{text-align:center;color:#fff;margin-bottom:20px}
    .logo{display:inline-flex;align-items:center;gap:8px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.22);padding:7px 14px;border-radius:999px;font-weight:800;font-size:12px;letter-spacing:.08em}
    .card{background:#fff;border-radius:24px;overflow:hidden;border:1px solid #D1E7DD;box-shadow:0 20px 50px rgba(15,61,46,.14)}
    .hero{background:linear-gradient(135deg,#0F3D2E 0%,#16A34A 100%);color:#fff;padding:28px 24px;text-align:center}
    .occ{display:inline-block;background:rgba(255,255,255,.18);padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;margin-bottom:10px}
    .for-name{font-size:15px;font-weight:700;color:#DCFCE7;margin-bottom:4px}
    .amount{font-size:40px;font-weight:900;letter-spacing:-.02em;margin:4px 0}
    .from{font-size:14px;opacity:.94}
    .slots{display:inline-block;margin-top:10px;background:rgba(255,255,255,.18);padding:4px 12px;border-radius:999px;font-size:12px;font-weight:700;color:#ECFDF5}
    .body{padding:24px}
    .status-row{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;gap:8px;flex-wrap:wrap}
    .badge{display:inline-block;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:800;background:${badge.bg};color:${badge.fg}}
    .ref{font-size:12px;color:#334155;font-family:monospace;font-weight:600}
    .msg-box{background:#ECFDF5;border:1px solid #BBF7D0;border-radius:14px;padding:14px 16px;margin-bottom:18px;font-size:14px;line-height:1.5;color:#0F3D2E}
    .meta{font-size:13px;color:#334155;margin-bottom:18px;line-height:1.6}
    .tabs{display:flex;gap:8px;margin-bottom:14px}
    .tab{flex:1;padding:12px 10px;border-radius:10px;border:1.5px solid #CBD5E1;background:#F3F8F5;color:#0F3D2E;font-weight:800;cursor:pointer;font-size:13px;transition:all .15s;touch-action:manipulation}
    .tab.active{background:#0F3D2E;color:#fff;border-color:#0F3D2E}
    label{display:block;font-size:12px;font-weight:700;color:#0F3D2E;margin:10px 0 4px}
    input{width:100%;padding:11px 12px;border:1.5px solid #94A3B8;border-radius:10px;font-size:14px;color:#102A22;background:#F8FBF9}
    input::placeholder{color:#475569;opacity:1}
    input:focus{outline:none;border-color:#0F3D2E;background:#fff}
    .row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
    .terms-row{display:flex;align-items:flex-start;gap:8px;margin-top:12px;font-size:12px;color:#334155;line-height:1.4}
    .terms-row input{width:auto;margin-top:2px}
    .btn{width:100%;margin-top:14px;padding:13px 16px;border:none;border-radius:12px;background:#16A34A;color:#fff;font-size:15px;font-weight:800;cursor:pointer;touch-action:manipulation}
    .btn.secondary{background:#0F3D2E}
    .btn.outline{background:#F3F8F5;color:#0F3D2E;border:1.5px solid #0F3D2E}
    .btn:disabled{opacity:.6;cursor:not-allowed}
    .alert{margin-top:12px;padding:12px;border-radius:10px;font-size:13px;display:none;line-height:1.45}
    .alert.err{background:#FEF2F2;color:#991B1B;border:1px solid #FECACA;display:block}
    .alert.ok{background:#ECFDF5;color:#166534;border:1px solid #BBF7D0;display:block}
    .account-box{padding:14px;border-radius:12px;background:#ECFDF5;border:1px solid #86EFAC;color:#0F3D2E;font-size:14px;margin-bottom:8px}
    .hidden{display:none}
    .foot{text-align:center;font-size:12px;color:#4B6359;margin-top:16px}
  </style>
</head>
<body>
  <div class="wrap" id="giftClaimApp" data-gift-token="${safeToken}" data-gift-reference="${reference}" data-gift-amount="${escapeHtml(String(perPersonAmount || 0))}">
    <div class="top">
      <div class="logo">SERVICEPAY GIFT LINK</div>
    </div>
    <div class="card">
      <div class="hero">
        <div class="occ">${occasion}</div>
        ${recipientName ? `<div class="for-name">For ${recipientName}</div>` : ""}
        <div class="amount">${escapeHtml(amountText)}</div>
        <div class="from">Sent with care by <strong>${senderName}</strong></div>
        ${
          isCampaign
            ? `<div class="slots">${remainingRecipients} of ${maxRecipients} gifts remaining</div>`
            : ""
        }
      </div>
      <div class="body">
        <div class="status-row">
          <span class="badge" id="giftStatusBadge">${escapeHtml(badge.label)}</span>
          <span class="ref">Ref: ${reference}</span>
        </div>
        ${message ? `<div class="msg-box">&ldquo;${message}&rdquo;</div>` : ""}
        <div class="meta">
          ${recipientName ? `<div>Recipient: <strong>${recipientName}</strong></div>` : ""}
          ${expiresText ? `<div>Expires: <strong>${expiresText}</strong></div>` : ""}
          ${phoneHint ? `<div>Reserved for phone: <strong>${phoneHint}</strong></div>` : ""}
        </div>

        ${
          gift.claimable
            ? `
        <div id="authSection">
          <div class="tabs" role="tablist">
            <button type="button" role="tab" aria-selected="true" class="tab active" id="tabLogin">Sign In &amp; Claim</button>
            <button type="button" role="tab" aria-selected="false" class="tab" id="tabRegister">New to ServicePay</button>
          </div>
          <form id="loginForm" novalidate>
            <label for="loginIdentifier">Phone Number or Email</label>
            <input id="loginIdentifier" autocomplete="username" required placeholder="08012345678 or email@example.com" />
            <label for="loginPassword">Password / 6-Digit Passcode</label>
            <input id="loginPassword" type="password" autocomplete="current-password" required placeholder="Enter your password or passcode" />
            <button type="submit" class="btn" id="loginBtn">Sign In &amp; Claim ${escapeHtml(amountText)}</button>
          </form>
          <form id="registerForm" class="hidden" novalidate>
            <label for="regName">Full Name</label>
            <input id="regName" autocomplete="name" required placeholder="Your full name" value="${recipientName}" />
            <label for="regPhone">Phone Number (11 digits)</label>
            <input id="regPhone" type="tel" autocomplete="tel" required maxlength="14" placeholder="08012345678" />
            <label for="regEmail">Email Address</label>
            <input id="regEmail" type="email" autocomplete="email" required placeholder="you@example.com" />
            <div class="row2">
              <div>
                <label for="regState">State</label>
                <input id="regState" required placeholder="e.g. Kano" />
              </div>
              <div>
                <label for="regLga">Local Government</label>
                <input id="regLga" required placeholder="e.g. Nassarawa" />
              </div>
            </div>
            <label for="regPassword">Password / Passcode (6 digits)</label>
            <input id="regPassword" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" required placeholder="6-digit numeric passcode" />
            <label for="regConfirmPassword">Confirm Password / Passcode</label>
            <input id="regConfirmPassword" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" required placeholder="Re-enter 6-digit passcode" />
            <label for="regPin">Transaction PIN (4 digits)</label>
            <input id="regPin" type="password" inputmode="numeric" maxlength="4" autocomplete="off" required placeholder="4-digit PIN for payments" />
            <label for="regConfirmPin">Confirm Transaction PIN</label>
            <input id="regConfirmPin" type="password" inputmode="numeric" maxlength="4" autocomplete="off" required placeholder="Re-enter 4-digit PIN" />
            <label class="terms-row">
              <input id="regTerms" type="checkbox" checked />
              <span>I accept the ServicePay Terms of Service and Privacy Policy and want to claim Gift ${reference}.</span>
            </label>
            <button type="submit" class="btn" id="regBtn">Create Account &amp; Claim ${escapeHtml(amountText)}</button>
          </form>
        </div>

        <div id="confirmClaimSection" class="hidden">
          <div class="account-box">
            <div style="font-size:12px;color:#4B6359;font-weight:700;margin-bottom:4px">Signed in to ServicePay</div>
            <strong id="signedInAccountLabel">ServicePay Account</strong>
          </div>
          <button type="button" class="btn" id="claimBtn">Claim ${escapeHtml(amountText)} to My Wallet</button>
          <button type="button" class="btn outline" id="backToAuthBtn" style="margin-top:8px">Use a Different Account</button>
        </div>

        <div id="claimedSection" class="hidden" style="text-align:center;padding:12px 0">
          <h2 style="color:#16A34A;margin:0 0 8px">Gift Claimed!</h2>
          <p id="claimedSummary" style="font-size:14px;color:#334155;margin:0 0 16px;line-height:1.5"></p>
          <a href="https://servicepay.ng" style="display:inline-block;background:#0F3D2E;color:#fff;text-decoration:none;padding:12px 22px;border-radius:12px;font-weight:700">Open ServicePay Wallet</a>
        </div>
        <div id="alertBox" class="alert" role="alert"></div>
        `
            : `
        <div style="text-align:center;padding:12px 0">
          <p style="font-size:14px;color:#334155;margin:0 0 16px">
            ${
              gift.campaignStatus === "COMPLETED" || gift.giftStatus === "CLAIMED"
                ? isCampaign
                  ? "All gifts in this ServicePay Cash Gift campaign have already been claimed."
                  : "This ServicePay Cash Gift has already been claimed."
                : gift.campaignStatus === "CANCELLED" || gift.giftStatus === "CANCELLED"
                ? "This ServicePay Gift Link was cancelled by the sender."
                : "This ServicePay Gift Link has expired and any unused funds were returned to the sender."
            }
          </p>
          <a href="https://servicepay.ng" style="display:inline-block;background:#0F3D2E;color:#fff;text-decoration:none;padding:12px 22px;border-radius:12px;font-weight:700">Visit ServicePay</a>
        </div>
        `
        }
      </div>
    </div>
    <div class="foot">Protected by ServicePay Atomic Wallet Ledger</div>
  </div>
  <script src="/gift/claim.js?v=3" defer></script>
</body>
</html>`;
}

// External script because the page CSP blocks inline scripts.
const PASSWORD_TOGGLE_JS = `
(function () {
  var EYE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>';
  function icon(hidden) { return EYE + (hidden ? '<path d="M4 20L20 4"/>' : '') + '</svg>'; }
  function enhance(input) {
    if (input.getAttribute('data-eye')) return;
    input.setAttribute('data-eye', '1');
    var style = window.getComputedStyle(input);
    var wrap = document.createElement('span');
    wrap.style.display = 'block';
    wrap.style.position = 'relative';
    wrap.style.marginTop = style.marginTop;
    wrap.style.marginBottom = style.marginBottom;
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    input.style.margin = '0';
    input.style.width = '100%';
    input.style.paddingRight = '46px';
    var button = document.createElement('button');
    button.type = 'button';
    button.style.cssText = 'position:absolute;right:0;top:0;bottom:0;width:44px;margin:0;padding:0;border:0;background:transparent;color:#0B6E4F;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:none;';
    function paint() {
      var hidden = input.type === 'password';
      button.innerHTML = icon(hidden);
      button.setAttribute('aria-label', hidden ? 'Show password' : 'Hide password');
    }
    button.addEventListener('click', function () {
      input.type = input.type === 'password' ? 'text' : 'password';
      paint();
    });
    paint();
    wrap.appendChild(button);
  }
  function scan() { Array.prototype.forEach.call(document.querySelectorAll('input[type=password]'), enhance); }
  scan();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
})();
`;

// Serve external same-origin JS so strict Helmet CSP (script-src 'self'; script-src-attr 'none') allows all interactions
router.get("/claim.js", (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  return res.status(200).send(CLAIM_CLIENT_JS + PASSWORD_TOGGLE_JS);
});

router.get("/:token", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  try {
    const gift = await giftLinkService.getPublicGiftLinkPreview(req.params.token);
    return res.status(200).send(renderGiftHtml({ gift, token: req.params.token }));
  } catch (error) {
    const status = error?.statusCode === 404 ? 404 : 400;
    return res
      .status(status)
      .send(renderGiftHtml({ gift: null, token: req.params.token, notFoundMessage: error?.message }));
  }
});

module.exports = router;
module.exports.renderGiftHtml = renderGiftHtml;
module.exports.CLAIM_CLIENT_JS = CLAIM_CLIENT_JS;
