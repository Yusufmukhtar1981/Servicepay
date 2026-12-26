const crypto = require("crypto");
const express = require("express");
const { ALLOWED_TRANSITIONS } = require("../services/logisticsPartner/lpnEngine.service");
const router = express.Router();

const BASE_CSS = `
:root { --sp-dark:#073B2A; --sp-green:#0B6E4F; --sp-soft:#EBF5F0; --sp-border:#D2E4DA; --sp-ink:#102A1F; --sp-muted:#4A6357; }
* { box-sizing:border-box; }
body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#F4F8F6; color:var(--sp-ink); }
header { background:var(--sp-dark); color:#fff; padding:14px 20px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; }
header h1 { margin:0; font-size:18px; }
.tag { font-size:12px; color:#B7E4C7; }
.wrap { max-width:1120px; margin:20px auto; padding:0 16px 40px; }
.card { background:#fff; border:1px solid var(--sp-border); border-radius:12px; padding:18px; margin-bottom:16px; box-shadow:0 2px 8px rgba(7,59,42,.04); }
.grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(195px,1fr)); gap:12px; }
.kpi { background:#fff; border:1px solid var(--sp-border); border-radius:10px; padding:14px; }
.kpi .val { font-size:20px; font-weight:800; color:var(--sp-green); }
.kpi .lbl { font-size:12px; color:var(--sp-muted); margin-top:4px; }
.btn { background:var(--sp-green); color:#fff; border:none; border-radius:8px; padding:9px 14px; font-weight:600; cursor:pointer; font-size:13px; text-decoration:none; display:inline-block; }
.btn:disabled { opacity:.6; cursor:not-allowed; }
.btn-alt { background:#1F4F3C; }
.btn-out { background:#fff; color:var(--sp-green); border:1px solid var(--sp-green); }
input, select, textarea { width:100%; padding:9px 10px; border:1px solid var(--sp-border); border-radius:8px; font-size:13.5px; margin-top:4px; margin-bottom:10px; background:#fff; }
label { font-size:12.5px; font-weight:600; color:var(--sp-muted); display:block; }
.row { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; }
.badge { display:inline-block; padding:3px 8px; border-radius:999px; font-size:11px; font-weight:700; background:var(--sp-soft); color:var(--sp-green); }
.err { background:#FEE2E2; color:#991B1B; padding:10px 12px; border-radius:8px; margin-bottom:12px; font-size:13px; }
.ok { background:#DCFCE7; color:#166534; padding:10px 12px; border-radius:8px; margin-bottom:12px; font-size:13px; }
table { width:100%; border-collapse:collapse; font-size:13px; }
th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--sp-border); }
.nav { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px; }
.nav button { background:#fff; border:1px solid var(--sp-border); color:var(--sp-ink); border-radius:8px; padding:7px 11px; font-size:12.5px; font-weight:600; cursor:pointer; }
.nav button.active { background:var(--sp-green); color:#fff; border-color:var(--sp-green); }
.timeline { border-left:3px solid var(--sp-green); padding-left:14px; margin:12px 0; }
.timeline .step { margin-bottom:12px; }
.orders { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(280px,100%),1fr)); gap:12px; }
.order { margin:0; min-width:0; overflow-wrap:anywhere; }
.order-head { display:flex; justify-content:space-between; gap:8px; align-items:flex-start; flex-wrap:wrap; }
.muted { color:var(--sp-muted); font-size:12px; }
.actions summary { list-style:none; }
.actions > div { display:flex; flex-direction:column; gap:6px; margin-top:8px; }
.shade { position:fixed; inset:0; background:rgba(0,0,0,.45); display:flex; align-items:center; justify-content:center; z-index:900; }
.shade > .card { width:92%; max-width:460px; max-height:90vh; overflow:auto; margin:0; overflow-wrap:anywhere; }
`;

// These two dashboards use inline scripts, which the site-wide security policy
// blocks. Allow them here only, and neutralise markup in every API string first.
const PAGE_CSP = "default-src 'self';base-uri 'self';form-action 'self';frame-ancestors 'self';object-src 'none';img-src 'self' data:;style-src 'self' 'unsafe-inline';script-src 'self' 'unsafe-inline';script-src-attr 'unsafe-inline';frame-src 'self' blob:";
const SAFE_JSON_JS = "function spSafe(v){if(typeof v==='string')return v.replace(/</g,'\\u2039').replace(/>/g,'\\u203a').replace(/\"/g,'\\u201d').replace(/'/g,'\\u2019');if(Array.isArray(v))return v.map(spSafe);if(v&&typeof v==='object')Object.keys(v).forEach(function(k){v[k]=spSafe(v[k]);});return v;}";

// Public application and booking pages allow only their own script block, by nonce.
// Inline event handlers and injected scripts stay blocked.
const nonceCsp = (res) => {
  const nonce = crypto.randomBytes(16).toString("base64");
  res.set("Content-Security-Policy", `default-src 'self';base-uri 'self';form-action 'self';frame-ancestors 'self';object-src 'none';img-src 'self' data:;style-src 'self' 'unsafe-inline';script-src 'nonce-${nonce}';script-src-attr 'none'`);
  return nonce;
};

// 1. PUBLIC TRACKING PAGE (/track)
router.get("/track", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.set("Content-Security-Policy", PAGE_CSP);
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Track Delivery — ServicePay Logistics Partner Network</title><style>${BASE_CSS}</style></head>
<body>
<header><div><h1>ServicePay Public Delivery Tracking</h1><div class="tag">ServicePay Logistics Partner Network • Your Business. Our Technology.</div></div>
<a class="btn btn-alt" href="/partners">Partner Portal</a></header>
<div class="wrap">
  <div class="card">
    <label for="code">Enter Tracking Number</label>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <input id="code" style="flex:1;min-width:220px;margin:0;" placeholder="e.g. SPL-..." />
      <button class="btn" onclick="lookup()">Track Package</button>
    </div>
  </div>
  <div id="out"></div>
</div>
<script>
${SAFE_JSON_JS}
const params = new URLSearchParams(location.search);
if (params.get('code')) { document.getElementById('code').value = params.get('code'); setTimeout(lookup, 100); }
// ServicePay local, office and Interstate numbers: show status only, never addresses.
async function lookupServicePay(code, out) {
  for (const [url, key] of [['/api/delivery/track/', 'delivery'], ['/api/logistics/interstate/track/', 'shipment']]) {
    const r = await fetch(url + encodeURIComponent(code));
    if (!r.ok) continue;
    const d = spSafe(await r.json())[key];
    if (!d) continue;
    out.innerHTML = '<div class="card"><h2 style="margin:0;color:#073B2A;">ServicePay Delivery</h2><div class="tag" style="color:#4A6357;">Tracking: <strong>' + d.trackingNumber + '</strong></div>' +
      '<p><span class="badge">' + String(d.status || '').replace(/_/g, ' ') + '</span></p>' +
      (d.origin ? '<p style="font-size:13px;">Route: <strong>' + d.origin + ' &rarr; ' + d.destination + '</strong></p>' : '') +
      '<p style="font-size:12px;color:#4A6357;">Last updated ' + new Date(d.latestUpdate || d.updatedAt || d.createdAt).toLocaleString() + ' • Support 09136151515</p></div>';
    return true;
  }
  return false;
}
async function lookup() {
  const code = document.getElementById('code').value.trim();
  const out = document.getElementById('out');
  if (!code) return;
  out.innerHTML = '<div class="card">Searching...</div>';
  try {
    const r = await fetch('/api/logistics-partners/public/track/' + encodeURIComponent(code));
    const j = spSafe(await r.json());
    if (r.status === 404 && await lookupServicePay(code, out)) return;
    if (!r.ok || !j.success) { out.innerHTML = '<div class="err">' + (j.message || 'Tracking number not found.') + '</div>'; return; }
    const d = j.data;
    out.innerHTML = '<div class="card">' +
      '<div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;">' +
        '<div><h2 style="margin:0;color:#073B2A;">' + d.partnerCompanyName + '</h2><div class="tag" style="color:#4A6357;">Tracking: <strong>' + d.trackingNumber + '</strong> • Support: ' + (d.partnerSupportPhone || 'N/A') + '</div></div>' +
        '<span class="badge">' + d.currentStatus + '</span>' +
      '</div>' +
      '<p style="font-size:13px;">Route: <strong>' + d.originState + ' &rarr; ' + d.destinationState + '</strong> • Delivery Type: ' + d.deliveryType + ' • Proof of Delivery: <strong>' + d.proofOfDeliveryStatus + '</strong></p>' +
      '<div class="timeline">' + (d.timeline || []).map(t => '<div class="step"><strong>' + t.status + '</strong><div style="font-size:12px;color:#4A6357;">' + new Date(t.timestamp).toLocaleString() + (t.note ? ' — ' + t.note : '') + '</div></div>').join('') + '</div>' +
      '<div style="font-size:12px;color:#4A6357;margin-top:8px;">Privacy Protected • ' + d.poweredBy + '</div>' +
    '</div>';
  } catch (e) { out.innerHTML = '<div class="err">Unable to fetch tracking details right now.</div>'; }
}
</script></body></html>`);
});

// 2. PUBLIC REGISTRATION PAGE (/become-a-logistics-partner)
router.get("/become-a-logistics-partner", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  const nonce = nonceCsp(res);
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Become a Logistics Partner — ServicePay</title><style>${BASE_CSS}</style></head>
<body>
<header><div><h1>Become a Logistics Partner</h1><div class="tag">ServicePay Logistics Partner Network • Your Business. Our Technology.</div></div>
<a class="btn btn-alt" href="/partners">Partner Login</a></header>
<div class="wrap">
  <div id="statusBanner"></div>
  <div class="card" id="formCard">
    <h2 style="margin-top:0;color:#073B2A;">Partner Company Application</h2>
    <p style="font-size:13px;color:#4A6357;">Operate your delivery, courier, or logistics company with your own company identity, branches, riders, customers, and pricing using ServicePay technology. Independent partners remain responsible for their own regulatory licences and delivery operations.</p>
    <div class="row">
      <div><label>Company Name *</label><input id="companyName"/></div>
      <div><label>CAC Registration Number</label><input id="cacRegistrationNumber"/></div>
      <div><label>Courier / Logistics Licence Details</label><input id="courierLicenceDetails"/></div>
      <div><label>Company Logo URL (optional)</label><input id="companyLogoUrl"/></div>
      <div><label>Owner Full Name *</label><input id="ownerFullName"/></div>
      <div><label>Owner Phone Number *</label><input id="ownerPhone"/></div>
      <div><label>Company Email Address *</label><input id="email" type="email"/></div>
      <div><label>Company Support Phone *</label><input id="supportPhone"/></div>
      <div><label>Office Address *</label><input id="officeAddress"/></div>
      <div><label>State *</label><input id="state" placeholder="e.g. Lagos, Kano, FCT"/></div>
      <div><label>Local Government Area (LGA) *</label><input id="lga"/></div>
      <div><label>Business Coverage Areas (comma separated)</label><input id="coverageAreas" placeholder="Lagos, Ogun, Oyo"/></div>
      <div><label>Number of Branches</label><input id="declaredBranchCount" type="number" value="1"/></div>
      <div><label>Number of Riders</label><input id="declaredRiderCount" type="number" value="2"/></div>
      <div><label>Bank Name</label><input id="bankName"/></div>
      <div><label>Account Number</label><input id="accountNumber"/></div>
    </div>
    <div class="card" style="background:#F8FBF9;font-size:12px;" id="agreementBox">Loading partnership agreement template...</div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:12px;"><input id="agree" type="checkbox" style="width:auto;margin:0;"/> I accept the ServicePay Logistics Partner Agreement and Privacy Notice, and confirm our company maintains applicable business and logistics authorizations.</label>
    <div id="msg"></div>
    <button class="btn" id="submitBtn">Submit Partner Application</button>
  </div>
</div>
<script nonce="${nonce}">
${SAFE_JSON_JS}
document.getElementById('submitBtn').addEventListener('click', function () { submitApp(); });
fetch('/api/logistics-partners/public/config').then(r=>r.json()).then(j=>{
  const c = j.data || {};
  document.getElementById('agreementBox').innerText = (c.partnershipAgreementTemplate || '') + '\\n\\n' + (c.privacyNoticeTemplate || '');
  if (!c.publicOnboardingEnabled) {
    document.getElementById('statusBanner').innerHTML = '<div class="err">Public partner onboarding is currently closed while Head Office completes pre-launch review. Contact ServicePay Head Office for direct onboarding.</div>';
    document.getElementById('submitBtn').disabled = true;
  }
});
async function submitApp() {
  const msg = document.getElementById('msg');
  msg.innerHTML = '';
  const payload = {
    companyName: document.getElementById('companyName').value,
    cacRegistrationNumber: document.getElementById('cacRegistrationNumber').value,
    courierLicenceDetails: document.getElementById('courierLicenceDetails').value,
    companyLogoUrl: document.getElementById('companyLogoUrl').value,
    ownerFullName: document.getElementById('ownerFullName').value,
    ownerPhone: document.getElementById('ownerPhone').value,
    email: document.getElementById('email').value,
    supportPhone: document.getElementById('supportPhone').value,
    officeAddress: document.getElementById('officeAddress').value,
    state: document.getElementById('state').value,
    lga: document.getElementById('lga').value,
    coverageAreas: document.getElementById('coverageAreas').value,
    declaredBranchCount: Number(document.getElementById('declaredBranchCount').value || 1),
    declaredRiderCount: Number(document.getElementById('declaredRiderCount').value || 0),
    bankAccount: { bankName: document.getElementById('bankName').value, accountNumber: document.getElementById('accountNumber').value },
    partnershipAgreementAccepted: document.getElementById('agree').checked,
    privacyConsentAccepted: document.getElementById('agree').checked,
  };
  const r = await fetch('/api/logistics-partners/public/register', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) });
  const j = spSafe(await r.json());
  if (!r.ok || !j.success) { msg.innerHTML = '<div class="err">' + (j.message || 'Submission failed') + '</div>'; return; }
  msg.innerHTML = '<div class="ok">Application submitted! Partner ID: <strong>' + j.data.partner.partnerId + '</strong> (Status: PENDING_REVIEW). Head Office will review and activate your account.</div>';
}
</script></body></html>`);
});

// 3. PUBLIC PARTNER ONLINE BOOKING PAGE (/logistics/:slug)
router.get("/logistics/:slug", (req, res) => {
  const slug = String(req.params.slug || "").replace(/[^a-z0-9-]/gi, "");
  res.set("Content-Type", "text/html; charset=utf-8");
  const nonce = nonceCsp(res);
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Book Delivery — ServicePay Logistics Partner Network</title><style>${BASE_CSS}</style></head>
<body>
<header><div><h1 id="pName">Logistics Partner Booking</h1><div class="tag">ServicePay Logistics Partner Network • Powered by ServicePay Technology</div></div>
<a class="btn btn-alt" href="/track">Track Package</a></header>
<div class="wrap">
  <div id="partnerCard" class="card">Loading partner details...</div>
  <div class="card">
    <h2 style="margin-top:0;color:#073B2A;">Book a Delivery</h2>
    <div class="row">
      <div><label>Sender Full Name *</label><input id="senderName"/></div>
      <div><label>Sender Phone *</label><input id="senderPhone"/></div>
      <div><label>Pickup Address *</label><input id="senderAddress"/></div>
      <div><label>Pickup State *</label><input id="pickupState"/></div>
      <div><label>Receiver Full Name *</label><input id="receiverName"/></div>
      <div><label>Receiver Phone *</label><input id="receiverPhone"/></div>
      <div><label>Delivery Address *</label><input id="receiverAddress"/></div>
      <div><label>Destination State *</label><input id="destinationState"/></div>
      <div><label>Package Description *</label><input id="packageDescription"/></div>
      <div><label>Delivery Type</label><select id="deliveryType"><option value="STANDARD_DELIVERY">Standard Delivery</option><option value="EXPRESS_DELIVERY">Express Delivery</option><option value="SAME_DAY_DELIVERY">Same-Day Delivery</option><option value="INTERSTATE_DELIVERY">Interstate Delivery</option></select></div>
    </div>
    <div style="margin:12px 0;padding:12px;border:1px solid #DC2626;border-radius:8px;background:#FEF2F2;">
      <label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;font-size:13px;color:#1F2937;line-height:1.45;">
        <input id="pubProhibitedDecl" type="checkbox" style="width:18px;height:18px;margin-top:2px;flex-shrink:0;" />
        <span>
          <strong style="color:#B91C1C;display:block;margin-bottom:4px;">IMPORTANT NOTICE / MUHIMMIYAR SANARWA *</strong>
          <strong>English:</strong> I confirm that my package does not contain any illegal or prohibited items, and I accept responsibility for its contents.<br/>
          <strong>Hausa:</strong> Na tabbatar cewa kayana ba su ƙunshi wani abu da doka ta hana ba, kuma na amince da ɗaukar alhakin abubuwan da ke cikinsu.
        </span>
      </label>
    </div>
    <div id="bookMsg"></div>
    <button class="btn" id="bookBtn">Submit Delivery Request</button>
  </div>
</div>
<script nonce="${nonce}">
${SAFE_JSON_JS}
document.getElementById('bookBtn').addEventListener('click', function () { bookOrder(); });
const SLUG = ${JSON.stringify(slug)};
fetch('/api/logistics-partners/public/booking/' + encodeURIComponent(SLUG)).then(r=>r.json()).then(spSafe).then(j=>{
  if (!j.success) { document.getElementById('partnerCard').innerHTML = '<div class="err">' + (j.message || 'Partner not found') + '</div>'; return; }
  const p = j.data;
  document.getElementById('pName').innerText = p.companyName;
  document.getElementById('partnerCard').innerHTML = '<strong>' + p.companyName + '</strong> (' + p.partnerId + ')<br/><span style="font-size:13px;color:#4A6357;">' + p.officeAddress + ', ' + p.lga + ', ' + p.state + ' • Support: ' + p.supportPhone + '<br/>Coverage: ' + (p.coverageAreas || []).join(', ') + '</span>';
});
async function bookOrder() {
  const msg = document.getElementById('bookMsg');
  if (!document.getElementById('pubProhibitedDecl').checked) {
    msg.innerHTML = '<div class="err">You must accept the prohibited-items declaration before submitting. / Dole ne a amince da sanarwar hana kayan haram.</div>';
    return;
  }
  const body = {
    senderName: senderName.value, senderPhone: senderPhone.value, senderAddress: senderAddress.value, pickupState: pickupState.value,
    receiverName: receiverName.value, receiverPhone: receiverPhone.value, receiverAddress: receiverAddress.value, destinationState: destinationState.value,
    packageDescription: packageDescription.value, deliveryType: deliveryType.value, deliveryPrice: 0,
    prohibitedItemsDeclarationAccepted: true,
    orderCreationChannel: 'LOGISTICS_PARTNER_PUBLIC_BOOKING',
    idempotencyKey: 'pub-' + Date.now()
  };
  const r = await fetch('/api/logistics-partners/public/booking/' + encodeURIComponent(SLUG) + '/orders', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
  const j = spSafe(await r.json());
  if (!r.ok || !j.success) { msg.innerHTML = '<div class="err">' + (j.message || 'Booking failed') + '</div>'; return; }
  msg.innerHTML = '<div class="ok">Booking received! Tracking Number: <strong>' + j.data.order.trackingNumber + '</strong> • <a href="/track?code=' + encodeURIComponent(j.data.order.trackingNumber) + '">Track Delivery</a></div>';
}
</script></body></html>`);
});

// 4. DEDICATED RESPONSIVE PARTNER PORTAL (/partners) — All 17 Modules + Offline Draft Sync!
router.get("/partners", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.set("Content-Security-Policy", PAGE_CSP);
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Partner Portal — ServicePay Logistics Partner Network</title><style>${BASE_CSS}</style></head>
<body>
<header>
  <div><h1 id="hdrTitle">ServicePay Logistics Partner Portal</h1><div class="tag" id="hdrSub">Your Business. Our Technology.</div></div>
  <div id="hdrActions"><a class="btn btn-alt" href="/track">Public Tracking</a></div>
</header>
<div class="wrap">
  <div id="loginView" class="card" style="max-width:440px;margin:40px auto;">
    <h2 style="margin-top:0;color:#073B2A;">Partner Portal Sign In</h2>
    <label>Email Address</label><input id="lEmail" type="email"/>
    <label>Password</label><input id="lPass" type="password"/>
    <div id="lMsg"></div>
    <button class="btn" style="width:100%;" onclick="doLogin()">Sign In to Partner Portal</button>
    <p style="font-size:12px;color:#4A6357;margin-top:12px;text-align:center;">Need an account? <a href="/become-a-logistics-partner">Become a Logistics Partner</a></p>
  </div>

  <div id="portalView" style="display:none;">
    <div class="nav" id="navBar"></div>
    <div id="offlineBar"></div>
    <div id="content"></div>
  </div>
</div>
<script src="/api/printing/web.js"></script>
<script>
${SAFE_JSON_JS}
const MODULES = ['Dashboard','New Delivery','All Orders','Live Tracking','Riders','Branches','Employees','Customers','Receipts','Pricing','Financial Reports','Expenses','Service Credits','Complaints','Notifications','Company Settings','Support'];
let TOKEN = localStorage.getItem('sp_lpn_token') || '';
let SESSION = null;
let ACTIVE = 'Dashboard';
const DRAFT_KEY = 'sp_lpn_offline_drafts';

function api(path, opts = {}) {
  return fetch('/api/logistics-partners/portal' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN, ...(opts.headers || {}) }
  }).then(async r => { const j = spSafe(await r.json().catch(()=>({}))); if (!r.ok) throw new Error(j.message || 'Request failed'); return j.data; });
}

async function doLogin() {
  lMsg.innerHTML = '';
  try {
    const r = await fetch('/api/logistics-partners/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ email: lEmail.value.trim(), password: lPass.value }) });
    const j = spSafe(await r.json());
    if (!r.ok || !j.success) throw new Error(j.message || 'Login failed');
    TOKEN = j.data.token;
    localStorage.setItem('sp_lpn_token', TOKEN);
    SESSION = j.data;
    bootPortal();
  } catch (e) { lMsg.innerHTML = '<div class="err">' + e.message + '</div>'; }
}

function logout() { localStorage.removeItem('sp_lpn_token'); TOKEN = ''; location.reload(); }

async function bootPortal() {
  if (!TOKEN) return;
  try {
    if (!SESSION) SESSION = await api('/me');
    loginView.style.display = 'none';
    portalView.style.display = 'block';
    hdrTitle.innerText = SESSION.partner.companyName + ' (' + SESSION.partner.partnerId + ')';
    hdrSub.innerText = (SESSION.member.branchName || SESSION.partner.officeAddress) + ' • Manager/User: ' + SESSION.member.fullName + ' (' + SESSION.member.role + ')';
    hdrActions.innerHTML = '<a class="btn btn-alt" target="_blank" href="/logistics/' + SESSION.partner.slug + '">Public Booking Link</a> <button class="btn btn-out" onclick="logout()">Sign Out</button>';
    renderNav();
    renderOfflineBar();
    openModule(ACTIVE);
  } catch (e) { logout(); }
}

function renderNav() {
  navBar.innerHTML = MODULES.map(m => '<button class="' + (m === ACTIVE ? 'active' : '') + '" onclick="openModule(\\'' + m + '\\')">' + m + '</button>').join('');
}

function renderOfflineBar() {
  const drafts = JSON.parse(localStorage.getItem(DRAFT_KEY) || '[]');
  offlineBar.innerHTML = drafts.length
    ? '<div class="card" style="background:#FFFBEB;border-color:#F59E0B;"><strong>' + drafts.length + ' Offline Order Draft(s) Saved Locally</strong> (Not confirmed until synced with server) <button class="btn" style="margin-left:10px;" onclick="syncDrafts()">Sync Drafts Now</button></div>'
    : '';
}

async function syncDrafts() {
  const drafts = JSON.parse(localStorage.getItem(DRAFT_KEY) || '[]');
  if (!drafts.length) return;
  try {
    const res = await api('/orders/sync-drafts', { method:'POST', body:JSON.stringify({ drafts }) });
    localStorage.setItem(DRAFT_KEY, '[]');
    renderOfflineBar();
    alert('Synced ' + res.syncedCount + ' draft(s) successfully.');
    openModule('All Orders');
  } catch (e) { alert('Sync failed: ' + e.message); }
}

async function openModule(mod) {
  ACTIVE = mod;
  renderNav();
  content.innerHTML = '<div class="card">Loading ' + mod + '...</div>';
  try {
    if (mod === 'Dashboard' || mod === 'Financial Reports') {
      const d = await api('/dashboard?range=month');
      const k = d.kpis;
      content.innerHTML = '<div class="grid">' +
        kpi('Today Orders', k.todayTotalOrders) + kpi('Today Completed', k.todayCompletedDeliveries) +
        kpi('Pending', k.pendingDeliveries) + kpi('Assigned', k.assignedDeliveries) +
        kpi('In Transit', k.inTransitDeliveries) + kpi('Failed / Returned', k.failedDeliveries + ' / ' + k.returnedPackages) +
        kpi('Total Customers', k.totalCustomers) + kpi('Active / Avail Riders', k.activeRiders + ' / ' + k.availableRiders) +
        kpi('Branches / Staff', k.totalBranches + ' / ' + k.activeEmployees) +
        kpi('Delivery Revenue', '₦' + k.totalDeliveryRevenue) + kpi('Collected Payments', '₦' + k.totalCollectedPayments) +
        kpi('Outstanding', '₦' + k.outstandingCustomerPayments) + kpi('Operating Expenses', '₦' + k.operatingExpenses) +
        kpi('Platform Fees', '₦' + k.servicePayPlatformFees) + kpi('Est. Business Profit', '₦' + k.estimatedBusinessProfit) +
        kpi('Service Credits', '₦' + k.availableServiceCreditBalance) +
      '</div>';
    } else if (mod === 'New Delivery') {
      content.innerHTML = '<div class="card"><h3>Create Delivery Order (Walk-in / Online / Offline Draft)</h3><div class="row">' +
        '<div><label>Sender Name *</label><input id="oSN"/></div><div><label>Sender Phone *</label><input id="oSP"/></div>' +
        '<div><label>Sender Address *</label><input id="oSA"/></div><div><label>Pickup State *</label><input id="oPS" value="' + SESSION.partner.state + '"/></div>' +
        '<div><label>Receiver Name *</label><input id="oRN"/></div><div><label>Receiver Phone *</label><input id="oRP"/></div>' +
        '<div><label>Receiver Address *</label><input id="oRA"/></div><div><label>Destination State *</label><input id="oDS" value="' + SESSION.partner.state + '"/></div>' +
        '<div><label>Package Description *</label><input id="oPD"/></div><div><label>Delivery Fee (₦)</label><input id="oPR" type="number" value="2500"/></div>' +
        '<div><label>Payment Method</label><select id="oPM"><option value="CASH">Cash</option><option value="BANK_TRANSFER">Bank Transfer</option><option value="POS">POS</option><option value="CASH_ON_DELIVERY">Cash on Delivery</option></select></div>' +
        '<div><label>Payment Status</label><select id="oPST"><option value="PAID">Paid</option><option value="UNPAID">Unpaid (Invoice)</option><option value="PART_PAYMENT">Part Payment</option></select></div>' +
      '</div>' +
      '<div style="margin:12px 0;padding:12px;border:1px solid #DC2626;border-radius:8px;background:#FEF2F2;">' +
        '<label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;font-size:12.5px;color:#1F2937;line-height:1.45;">' +
          '<input id="oProhibitedDecl" type="checkbox" style="width:18px;height:18px;margin-top:2px;flex-shrink:0;" />' +
          '<span><strong style="color:#B91C1C;display:block;margin-bottom:4px;">CUSTOMER PROHIBITED-ITEMS DECLARATION (Required — confirm customer acceptance)</strong>' +
          '<strong>English:</strong> I confirm that my package does not contain any illegal or prohibited items, and I accept responsibility for its contents.<br/>' +
          '<strong>Hausa:</strong> Na tabbatar cewa kayana ba su ƙunshi wani abu da doka ta hana ba, kuma na amince da ɗaukar alhakin abubuwan da ke cikinsu.</span>' +
        '</label>' +
      '</div>' +
      '<button class="btn" onclick="createOrder(false)">Create Confirmed Order</button> <button class="btn btn-out" onclick="createOrder(true)">Save Offline Draft</button></div>';
    } else if (mod === 'All Orders' || mod === 'Receipts') {
      await renderOrders(mod);
    } else if (mod === 'Branches') {
      const rows = await api('/branches');
      content.innerHTML = '<div class="card"><h3>Branches (' + rows.length + ')</h3>' + rows.map(b => '<p><strong>' + b.branchName + '</strong> (' + b.branchCode + ') — ' + b.address + ', ' + b.lga + ', ' + b.state + ' • Manager: ' + b.managerName + '</p>').join('') + '</div>';
    } else if (mod === 'Riders') {
      await renderRiders();
    } else if (mod === 'Employees') {
      const rows = await api('/staff');
      content.innerHTML = '<div class="card"><h3>Employees (' + rows.length + ')</h3>' + rows.map(s => '<p><strong>' + s.fullName + '</strong> (' + s.email + ') — <span class="badge">' + s.role + '</span></p>').join('') + '</div>';
    } else if (mod === 'Customers') {
      const rows = await api('/customers');
      content.innerHTML = '<div class="card"><h3>Partner Customers (' + rows.length + ')</h3>' + rows.map(c => '<p><strong>' + c.fullName + '</strong> (' + c.phone + ') — Orders: ' + c.totalOrders + ' • Completed: ' + c.completedOrders + ' • Outstanding: ₦' + c.outstandingBalance + '</p>').join('') + '</div>';
    } else if (mod === 'Pricing') {
      const rows = await api('/pricing');
      content.innerHTML = '<div class="card"><h3>Custom Delivery Pricing (' + rows.length + ')</h3>' + (rows.length ? rows.map(p => '<p><strong>' + p.ruleName + '</strong> (' + p.pricingType + ') — Base ₦' + p.basePriceNgn + '</p>').join('') : '<p>No custom pricing rules configured yet.</p>') + '</div>';
    } else if (mod === 'Expenses') {
      const rows = await api('/expenses');
      content.innerHTML = '<div class="card"><h3>Operating Expenses (' + rows.length + ')</h3>' + (rows.length ? rows.map(e => '<p><strong>' + e.title + '</strong> (' + e.category + ') — ₦' + e.amountNgn + '</p>').join('') : '<p>No expenses recorded yet.</p>') + '</div>';
    } else if (mod === 'Service Credits') {
      const b = await api('/billing');
      content.innerHTML = '<div class="card"><h3>ServicePay Platform Service Credits</h3><p>Available Balance: <strong>₦' + b.availableServiceCreditBalance + '</strong> • Outstanding Fees: <strong>₦' + b.outstandingPlatformFees + '</strong> • Trial Ends: <strong>' + (b.trialEndsAt ? new Date(b.trialEndsAt).toDateString() : 'N/A') + '</strong></p><p style="font-size:12.5px;color:#4A6357;">Prepaid service credits are non-transferable and used exclusively for ServicePay platform fees.</p></div>';
    } else if (mod === 'Complaints') {
      const rows = await api('/complaints');
      content.innerHTML = '<div class="card"><h3>Customer Complaints (' + rows.length + ')</h3>' + (rows.length ? rows.map(c => '<p><strong>' + c.complaintReference + '</strong> — ' + c.category + ' • ' + c.customerName + ' (<span class="badge">' + c.status + '</span>)</p>').join('') : '<p>No open complaints.</p>') + '</div>';
    } else if (mod === 'Notifications') {
      const rows = await api('/notifications');
      content.innerHTML = '<div class="card"><h3>Notifications (' + rows.length + ')</h3>' + rows.map(n => '<p><strong>' + n.title + '</strong> — ' + n.message + '</p>').join('') + '</div>';
    } else if (mod === 'Live Tracking') {
      content.innerHTML = '<div class="card"><h3>Live Public Tracking Link</h3><p>Share <a target="_blank" href="/track">https://api.servicepay.ng/track</a> or scan the QR code printed on every co-branded delivery receipt.</p></div>';
    } else if (mod === 'Company Settings') {
      content.innerHTML = '<div class="card"><h3>Printer Settings</h3><button class="btn" onclick="SPPrint.settings()">Open printer settings</button></div><div class="card"><h3>Company Profile & Booking Page</h3><p><strong>' + SESSION.partner.companyName + '</strong> • Partner ID: ' + SESSION.partner.partnerId + '<br/>Public Online Booking URL: <a target="_blank" href="/logistics/' + SESSION.partner.slug + '">/logistics/' + SESSION.partner.slug + '</a></p></div>';
    } else {
      content.innerHTML = '<div class="card"><h3>ServicePay Partner Support</h3><p>For billing adjustments, credit top-ups, branch limits, or technical support, contact ServicePay Head Office Support.</p></div>';
    }
  } catch (e) { content.innerHTML = '<div class="err">' + e.message + '</div>'; }
}

let ORDERS = [];
const NEXT_STATUS = ${JSON.stringify(ALLOWED_TRANSITIONS)};
const words = v => String(v || '').replace(/_/g, ' ');

async function renderOrders(mod) {
  ORDERS = await api('/orders');
  if (ACTIVE !== mod) return;
  content.innerHTML = '<div class="card"><button class="btn btn-out" style="float:right" onclick="SPPrint.settings()">Printer settings</button><h3>' + mod + ' (' + ORDERS.length + ')</h3></div>' +
    '<div class="orders">' + ORDERS.map((o, i) =>
      '<div class="card order"><div class="order-head"><strong>' + o.trackingNumber + '</strong><span class="badge">' + words(o.status) + '</span></div>' +
      '<p>' + o.senderName + ' &rarr; ' + o.receiverName + '<br/><span class="muted">' + o.pickupState + ' &rarr; ' + o.destinationState + ' • Rider: ' + (o.assignedRiderName || 'Unassigned') + '</span><br/>₦' + o.totalAmount + ' (' + words(o.paymentStatus) + ')</p>' +
      '<details class="actions"><summary class="btn">Actions</summary><div>' +
        [['view', 'View Details'], ['assign', 'Assign Rider'], ['status', 'Update Status'], ['receipt', 'Print Receipt'], ['waybill', 'Print Waybill'], ['label', 'Print Parcel Label'], ['pdf', 'Download PDF'], ['share', 'Share Receipt'], ['link', 'Share Tracking Link']]
          .map(a => '<button class="btn btn-out" onclick="orderAction(' + i + ',\\'' + a[0] + '\\')">' + a[1] + '</button>').join('') +
      '</div></details></div>').join('') + '</div>';
}

function sheet(title, body) {
  const shade = document.createElement('div');
  shade.className = 'shade';
  shade.innerHTML = '<div class="card"><h3>' + title + '</h3>' + body + '<div class="msg"></div><button class="btn btn-out" data-close>Close</button></div>';
  shade.querySelector('[data-close]').addEventListener('click', () => shade.remove());
  document.body.appendChild(shade);
  return shade;
}

async function submitSheet(shade, button, request) {
  const msg = shade.querySelector('.msg');
  button.disabled = true;
  msg.innerHTML = '<p>Saving...</p>';
  try {
    await request();
    shade.remove();
    await openModule(ACTIVE);
  } catch (e) {
    msg.innerHTML = '<div class="err">' + e.message + '</div>';
    button.disabled = false;
  }
}

async function orderAction(index, action) {
  const o = ORDERS[index];
  document.querySelectorAll('details.actions[open]').forEach(d => { d.open = false; });
  if (action === 'receipt' || action === 'waybill' || action === 'label') return SPPrint.open(o._id, o.trackingNumber, action);
  if (action === 'pdf' || action === 'share') return SPPrint.open(o._id, o.trackingNumber, 'receipt');
  if (action === 'link') {
    const link = location.origin + '/track?code=' + encodeURIComponent(o.trackingNumber);
    if (navigator.share) return navigator.share({ title: 'Track ' + o.trackingNumber, url: link }).catch(() => {});
    return navigator.clipboard.writeText(link).then(() => alert('Tracking link copied: ' + link), () => prompt('Copy this tracking link', link));
  }
  if (action === 'view') {
    return sheet(o.trackingNumber, [['Status', words(o.status)], ['Payment', words(o.paymentStatus) + ' • ' + words(o.paymentMethod)], ['Sender', o.senderName + ' • ' + o.senderPhone], ['Pickup', o.senderAddress + ', ' + o.pickupState], ['Receiver', o.receiverName + ' • ' + o.receiverPhone], ['Destination', o.receiverAddress + ', ' + o.destinationState], ['Package', o.packageDescription], ['Rider', o.assignedRiderName || 'Unassigned'], ['Total', '₦' + o.totalAmount]]
      .map(r => '<p><span class="muted">' + r[0] + '</span><br/>' + r[1] + '</p>').join(''));
  }
  const next = NEXT_STATUS[o.status] || [];
  if (action === 'assign') {
    if (!next.includes('RIDER_ASSIGNED')) return sheet('Assign Rider', '<p>A rider cannot be assigned while this order is ' + words(o.status) + '.</p>');
    let riders;
    try { riders = (await api('/riders')).filter(r => r.status === 'AVAILABLE' || r.status === 'BUSY'); }
    catch (e) { return alert(e.message); }
    if (!riders.length) return sheet('Assign Rider', '<p>No rider is online. Bring a rider online, then try again.</p>');
    const shade = sheet('Assign Rider — ' + o.trackingNumber, '<label>Rider</label><select id="sRider">' + riders.map(r => '<option value="' + r._id + '">' + r.fullName + ' (' + words(r.status) + ')</option>').join('') + '</select><button class="btn" data-save>Assign Rider</button> ');
    const save = shade.querySelector('[data-save]');
    save.addEventListener('click', () => submitSheet(shade, save, () => api('/orders/' + o._id + '/status', { method:'POST', body:JSON.stringify({ status:'RIDER_ASSIGNED', riderId: shade.querySelector('#sRider').value }) })));
    return;
  }
  const choices = next.filter(s => s !== 'RIDER_ASSIGNED');
  if (!choices.length) return sheet('Update Status', '<p>No further status change is allowed for a ' + words(o.status) + ' order.</p>');
  const shade = sheet('Update Status — ' + o.trackingNumber, '<label>New status</label><select id="sStatus">' + choices.map(s => '<option value="' + s + '">' + words(s) + '</option>').join('') + '</select>' +
    '<label>Reason (required for failed, returned or cancelled)</label><input id="sReason"/><label>Receiver name (required for delivered)</label><input id="sName"/><label>Delivery OTP (if issued)</label><input id="sOtp" inputmode="numeric"/><button class="btn" data-save>Save Status</button> ');
  const save = shade.querySelector('[data-save]');
  save.addEventListener('click', () => submitSheet(shade, save, () => api('/orders/' + o._id + '/status', { method:'POST', body:JSON.stringify({ status: shade.querySelector('#sStatus').value, reason: shade.querySelector('#sReason').value, proofOfDelivery: { receiverName: shade.querySelector('#sName').value, otp: shade.querySelector('#sOtp').value } }) })));
}

async function renderRiders() {
  const rows = await api('/riders');
  if (ACTIVE !== 'Riders') return;
  const own = SESSION.member.role === 'LOGISTICS_PARTNER_RIDER';
  content.innerHTML = '<div class="card"><h3>Riders (' + rows.length + ')</h3><p class="muted">Updates every 20 seconds.</p>' +
    (own ? '<button class="btn" onclick="setOwnAvailability(\\'AVAILABLE\\',this)">Go Online</button> <button class="btn btn-out" onclick="setOwnAvailability(\\'OFFLINE\\',this)">Go Offline</button>' : '') +
    '<div id="riderMsg"></div>' +
    rows.map(r => '<p><strong>' + r.fullName + '</strong> (' + r.riderCode + ') — ' + r.phone + ' • ' + r.vehicleType + ' • <span class="badge">' + (r.status === 'AVAILABLE' ? 'ONLINE' : r.status === 'BUSY' ? 'ON A JOB' : r.status) + '</span>' +
      (!own && (r.status === 'AVAILABLE' || r.status === 'OFFLINE' || r.status === 'BUSY') ? ' <button class="btn btn-out" onclick="setRiderStatus(\\'' + r._id + '\\',\\'' + (r.status === 'OFFLINE' ? 'AVAILABLE' : 'OFFLINE') + '\\',this)">' + (r.status === 'OFFLINE' ? 'Set Online' : 'Set Offline') + '</button>' : '') + '</p>').join('') + '</div>';
}

async function changeAvailability(button, request, done) {
  button.disabled = true;
  riderMsg.innerHTML = '<p>Saving...</p>';
  try {
    await request();
    await renderRiders();
    riderMsg.innerHTML = '<div class="ok">' + done + '</div>';
  } catch (e) {
    riderMsg.innerHTML = '<div class="err">' + e.message + '</div>';
    button.disabled = false;
  }
}
function setRiderStatus(id, status, button) {
  return changeAvailability(button, () => api('/riders/' + id, { method:'PATCH', body:JSON.stringify({ status }) }), 'Rider status saved.');
}
function setOwnAvailability(status, button) {
  return changeAvailability(button, () => api('/riders/me/availability', { method:'POST', body:JSON.stringify({ status }) }), status === 'AVAILABLE' ? 'You are now online.' : 'You are now offline.');
}
setInterval(() => { if (TOKEN && SESSION && ACTIVE === 'Riders' && !document.hidden) renderRiders().catch(() => {}); }, 20000);

function kpi(l, v) { return '<div class="kpi"><div class="val">' + v + '</div><div class="lbl">' + l + '</div></div>'; }

async function createOrder(asDraft) {
  const declBox = document.getElementById('oProhibitedDecl');
  if (!declBox || !declBox.checked) {
    alert('Customer must accept the prohibited-items declaration before creating this order.');
    return;
  }
  const payload = {
    senderName: oSN.value, senderPhone: oSP.value, senderAddress: oSA.value, pickupState: oPS.value,
    receiverName: oRN.value, receiverPhone: oRP.value, receiverAddress: oRA.value, destinationState: oDS.value,
    packageDescription: oPD.value, deliveryPrice: Number(oPR.value || 0), paymentMethod: oPM.value, paymentStatus: oPST.value,
    prohibitedItemsDeclarationAccepted: true,
    orderCreationChannel: asDraft ? 'LOGISTICS_PARTNER_OFFLINE_DRAFT' : 'LOGISTICS_PARTNER_DASHBOARD',
    clientDraftId: 'dft-' + Date.now()
  };
  if (asDraft || !navigator.onLine) {
    const drafts = JSON.parse(localStorage.getItem(DRAFT_KEY) || '[]');
    drafts.push(payload);
    localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
    renderOfflineBar();
    alert('Saved locally as an offline draft. Sync when online to confirm tracking number.');
    return;
  }
  const res = await api('/orders', { method:'POST', body:JSON.stringify(payload) });
  alert('Order confirmed! Tracking Number: ' + res.order.trackingNumber + ' | Delivery OTP: ' + (res.deliveryOtp || 'N/A'));
  openModule('All Orders');
  SPPrint.afterRegistration(res.order._id, res.order.trackingNumber);
}

window.addEventListener('online', () => { renderOfflineBar(); });
if (TOKEN) bootPortal();
</script></body></html>`);
});

module.exports = router;
