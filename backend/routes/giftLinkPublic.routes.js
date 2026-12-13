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

function statusBadgeConfig(giftStatus) {
  switch (String(giftStatus || "").toUpperCase()) {
    case "CLAIMED":
      return { label: "Claimed", bg: "#DCFCE7", fg: "#166534" };
    case "EXPIRED":
      return { label: "Expired", bg: "#FEF3C7", fg: "#92400E" };
    case "CANCELLED":
      return { label: "Cancelled", bg: "#FEE2E2", fg: "#991B1B" };
    case "REFUNDED":
      return { label: "Refunded", bg: "#E0E7FF", fg: "#3730A3" };
    default:
      return { label: "Pending Claim", bg: "#ECFDF5", fg: "#0F3D2E" };
  }
}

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

  const badge = statusBadgeConfig(gift.giftStatus);
  const amountText = formatNaira(gift.amount);
  const senderName = escapeHtml(gift.senderName);
  const occasion = escapeHtml(gift.occasion);
  const message = escapeHtml(gift.message || "");
  const reference = escapeHtml(gift.reference);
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
  <title>${senderName} sent you a ${escapeHtml(amountText)} ServicePay Cash Gift</title>
  <meta property="og:title" content="${senderName} sent you a ${escapeHtml(amountText)} ServicePay Cash Gift!" />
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
    .amount{font-size:40px;font-weight:900;letter-spacing:-.02em;margin:4px 0}
    .from{font-size:14px;opacity:.92}
    .body{padding:24px}
    .status-row{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;gap:8px;flex-wrap:wrap}
    .badge{display:inline-block;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:800;background:${badge.bg};color:${badge.fg}}
    .ref{font-size:12px;color:#4B6359;font-family:monospace}
    .msg-box{background:#ECFDF5;border:1px solid #BBF7D0;border-radius:14px;padding:14px 16px;margin-bottom:18px;font-size:14px;line-height:1.5;color:#0F3D2E}
    .meta{font-size:12px;color:#4B6359;margin-bottom:18px}
    .tabs{display:flex;gap:8px;margin-bottom:14px}
    .tab{flex:1;padding:10px;border-radius:10px;border:1px solid #D1E7DD;background:#F3F8F5;color:#0F3D2E;font-weight:700;cursor:pointer;font-size:13px}
    .tab.active{background:#0F3D2E;color:#fff;border-color:#0F3D2E}
    label{display:block;font-size:12px;font-weight:700;color:#0F3D2E;margin:10px 0 4px}
    input{width:100%;padding:11px 12px;border:1px solid #CBD5E1;border-radius:10px;font-size:14px}
    .btn{width:100%;margin-top:14px;padding:13px 16px;border:none;border-radius:12px;background:#16A34A;color:#fff;font-size:15px;font-weight:800;cursor:pointer}
    .btn.secondary{background:#0F3D2E}
    .btn:disabled{opacity:.6;cursor:not-allowed}
    .alert{margin-top:12px;padding:12px;border-radius:10px;font-size:13px;display:none}
    .alert.err{background:#FEF2F2;color:#991B1B;border:1px solid #FECACA;display:block}
    .alert.ok{background:#ECFDF5;color:#166534;border:1px solid #BBF7D0;display:block}
    .hidden{display:none}
    .foot{text-align:center;font-size:12px;color:#4B6359;margin-top:16px}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div class="logo">SERVICEPAY GIFT LINK</div>
    </div>
    <div class="card">
      <div class="hero">
        <div class="occ">${occasion}</div>
        <div class="amount">${escapeHtml(amountText)}</div>
        <div class="from">Sent with care by <strong>${senderName}</strong></div>
      </div>
      <div class="body">
        <div class="status-row">
          <span class="badge">${escapeHtml(badge.label)}</span>
          <span class="ref">Ref: ${reference}</span>
        </div>
        ${message ? `<div class="msg-box">&ldquo;${message}&rdquo;</div>` : ""}
        <div class="meta">
          ${expiresText ? `<div>Expires: <strong>${expiresText}</strong></div>` : ""}
          ${phoneHint ? `<div>Reserved for phone: <strong>${phoneHint}</strong></div>` : ""}
        </div>

        ${
          gift.claimable
            ? `
        <div id="authSection">
          <div class="tabs">
            <button type="button" class="tab active" id="tabLogin" onclick="switchMode('login')">Sign In &amp; Claim</button>
            <button type="button" class="tab" id="tabRegister" onclick="switchMode('register')">New to ServicePay</button>
          </div>
          <form id="loginForm" onsubmit="handleLogin(event)">
            <label>Phone Number or Email</label>
            <input id="loginIdentifier" required placeholder="08012345678 or email@example.com" />
            <label>Password / Passcode</label>
            <input id="loginPassword" type="password" required placeholder="Enter your password" />
            <button type="submit" class="btn" id="loginBtn">Continue to Claim ${escapeHtml(amountText)}</button>
          </form>
          <form id="registerForm" class="hidden" onsubmit="handleRegister(event)">
            <label>Full Name</label>
            <input id="regName" required placeholder="Your full name" />
            <label>Phone Number (11 digits)</label>
            <input id="regPhone" required placeholder="08012345678" />
            <label>Email Address</label>
            <input id="regEmail" type="email" required placeholder="you@example.com" />
            <label>Create 6-Digit Passcode</label>
            <input id="regPassword" type="password" required minlength="6" placeholder="6-digit passcode" />
            <button type="submit" class="btn" id="regBtn">Create Account &amp; Claim ${escapeHtml(amountText)}</button>
          </form>
        </div>

        <div id="otpSection" class="hidden">
          <p style="font-size:14px;color:#0F3D2E;margin:0 0 10px"><strong>Step 2: Verify Phone Ownership</strong></p>
          <p id="otpHint" style="font-size:13px;color:#4B6359;margin:0 0 12px"></p>
          <label>6-Digit Verification Code</label>
          <input id="otpCode" maxlength="6" placeholder="Enter 6-digit code" />
          <button type="button" class="btn" id="claimBtn" onclick="handleClaim()">Claim ${escapeHtml(amountText)} to My Wallet</button>
          <button type="button" class="btn secondary" style="margin-top:8px" onclick="requestOtp()">Resend Code</button>
        </div>

        <div id="claimedSection" class="hidden" style="text-align:center;padding:12px 0">
          <h2 style="color:#16A34A;margin:0 0 8px">Gift Claimed!</h2>
          <p id="claimedSummary" style="font-size:14px;color:#4B6359;margin:0 0 16px"></p>
          <a href="https://servicepay.ng" style="display:inline-block;background:#0F3D2E;color:#fff;text-decoration:none;padding:12px 22px;border-radius:12px;font-weight:700">Open ServicePay Wallet</a>
        </div>
        <div id="alertBox" class="alert"></div>
        `
            : `
        <div style="text-align:center;padding:12px 0">
          <p style="font-size:14px;color:#4B6359;margin:0 0 16px">
            ${
              gift.giftStatus === "CLAIMED"
                ? "This ServicePay Cash Gift has already been claimed."
                : gift.giftStatus === "CANCELLED"
                ? "This ServicePay Gift Link was cancelled by the sender."
                : "This ServicePay Gift Link has expired and unclaimed funds were returned to the sender."
            }
          </p>
          <a href="https://servicepay.ng" style="display:inline-block;background:#0F3D2E;color:#fff;text-decoration:none;padding:12px 22px;border-radius:12px;font-weight:700">Visit ServicePay</a>
        </div>
        `
        }
      </div>
    </div>
    <div class="foot">Protected by ServicePay Atomic Wallet Ledger &amp; Phone Verification</div>
  </div>
  <script>
    const GIFT_TOKEN = ${JSON.stringify(safeToken)};
    let authToken = '';
    const claimKey = 'web-claim-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);

    function showAlert(msg, ok) {
      const el = document.getElementById('alertBox');
      if (!el) return;
      el.textContent = msg;
      el.className = 'alert ' + (ok ? 'ok' : 'err');
    }

    function switchMode(mode) {
      document.getElementById('loginForm').classList.toggle('hidden', mode !== 'login');
      document.getElementById('registerForm').classList.toggle('hidden', mode !== 'register');
      document.getElementById('tabLogin').classList.toggle('active', mode === 'login');
      document.getElementById('tabRegister').classList.toggle('active', mode === 'register');
    }

    async function handleLogin(e) {
      e.preventDefault();
      showAlert('Signing in...', true);
      const id = document.getElementById('loginIdentifier').value.trim();
      const password = document.getElementById('loginPassword').value;
      const body = id.includes('@') ? { email: id, password } : { phone: id, password };
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !(json.token || (json.data && json.data.token))) {
        showAlert(json.message || 'Sign in failed. Please check your credentials.', false);
        return;
      }
      authToken = json.token || json.data.token;
      await requestOtp();
    }

    async function handleRegister(e) {
      e.preventDefault();
      showAlert('Creating your ServicePay account...', true);
      const payload = {
        fullName: document.getElementById('regName').value.trim(),
        phone: document.getElementById('regPhone').value.trim(),
        email: document.getElementById('regEmail').value.trim(),
        password: document.getElementById('regPassword').value,
        acceptTerms: true
      };
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAlert(json.message || 'Registration failed.', false);
        return;
      }
      authToken = json.token || (json.data && json.data.token) || '';
      if (!authToken) {
        const loginRes = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: payload.email, password: payload.password })
        });
        const loginJson = await loginRes.json().catch(() => ({}));
        authToken = loginJson.token || (loginJson.data && loginJson.data.token) || '';
      }
      if (!authToken) {
        showAlert('Account created! Please sign in to finish claiming your gift.', true);
        switchMode('login');
        return;
      }
      await requestOtp();
    }

    async function requestOtp() {
      const res = await fetch('/api/cash-gifts/links/' + encodeURIComponent(GIFT_TOKEN) + '/claim/request-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + authToken }
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAlert(json.message || 'Unable to send verification code.', false);
        return;
      }
      document.getElementById('authSection').classList.add('hidden');
      document.getElementById('otpSection').classList.remove('hidden');
      document.getElementById('otpHint').textContent = json.message || 'Enter the 6-digit verification code sent to your account.';
      showAlert(json.message || 'Verification code sent.', true);
    }

    async function handleClaim() {
      const otpCode = document.getElementById('otpCode').value.trim();
      const btn = document.getElementById('claimBtn');
      btn.disabled = true;
      const res = await fetch('/api/cash-gifts/links/' + encodeURIComponent(GIFT_TOKEN) + '/claim', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + authToken,
          'Idempotency-Key': claimKey
        },
        body: JSON.stringify({ otpCode, claimIdempotencyKey: claimKey })
      });
      const json = await res.json().catch(() => ({}));
      btn.disabled = false;
      if (!res.ok) {
        showAlert(json.message || 'Unable to claim Gift Link.', false);
        return;
      }
      document.getElementById('otpSection').classList.add('hidden');
      document.getElementById('claimedSection').classList.remove('hidden');
      document.getElementById('claimedSummary').textContent = json.message || 'Your ServicePay wallet has been credited!';
      showAlert('Cash Gift claimed successfully!', true);
    }
  </script>
</body>
</html>`;
}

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
