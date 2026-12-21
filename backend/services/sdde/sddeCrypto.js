const crypto = require("crypto");

function getEncryptionKey() {
  const raw =
    process.env.SDDE_ENCRYPTION_KEY ||
    process.env.EDUPAY_ACCOUNT_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    "sdde-ephemeral-test-only-key";
  return crypto.createHash("sha256").update(String(raw)).digest();
}

function encryptSecret(plaintext) {
  if (plaintext === undefined || plaintext === null || plaintext === "") return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const serialized = typeof plaintext === "string" ? plaintext : JSON.stringify(plaintext);
  const enc = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptSecret(ciphertext) {
  if (!ciphertext || typeof ciphertext !== "string" || !ciphertext.startsWith("v1:")) return "";
  const parts = ciphertext.split(":");
  if (parts.length !== 4) return "";
  const [, ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv("aes-256-gcm", getEncryptionKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]);
  return dec.toString("utf8");
}

function hashToken(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function maskPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length < 7) return "***";
  return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
}

function signWebhookPayload(payloadString, secret, timestampSec) {
  const ts = String(timestampSec || Math.floor(Date.now() / 1000));
  const sig = crypto
    .createHmac("sha256", String(secret))
    .update(`${ts}.${payloadString}`)
    .digest("hex");
  return { timestamp: ts, signature: `t=${ts},v1=${sig}` };
}

function verifyWebhookSignature(payloadString, signatureHeader, secret, maxSkewSec = 300) {
  if (!signatureHeader || !secret) return { ok: false, reason: "Missing webhook signature or secret." };
  const parts = Object.fromEntries(
    String(signatureHeader)
      .split(",")
      .map((kv) => kv.trim().split("="))
      .filter((pair) => pair.length === 2)
  );
  const ts = Number(parts.t);
  const provided = String(parts.v1 || "");
  if (!Number.isFinite(ts) || !provided) return { ok: false, reason: "Malformed webhook signature." };
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > maxSkewSec) {
    return { ok: false, reason: "Webhook timestamp outside allowed replay window." };
  }
  const expected = crypto
    .createHmac("sha256", String(secret))
    .update(`${ts}.${payloadString}`)
    .digest("hex");
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: "Invalid webhook signature." };
  }
  return { ok: true, timestamp: ts };
}

module.exports = {
  encryptSecret,
  decryptSecret,
  hashToken,
  maskPhone,
  signWebhookPayload,
  verifyWebhookSignature,
};
