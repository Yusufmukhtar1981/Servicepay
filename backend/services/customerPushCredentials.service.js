const crypto = require("node:crypto");
const tokenHash = value => crypto.createHash("sha256").update(value).digest("hex");
function key() {
  if (!process.env.JWT_SECRET) throw new Error("Push encryption unavailable");
  return crypto.hkdfSync("sha256", process.env.JWT_SECRET,
    "servicepay-customer-push", "device-token-storage-v1", 32);
}
function encryptToken(token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(b => b.toString("base64")).join(".");
}
function decryptToken(value) {
  const [iv, tag, encrypted] = value.split(".").map(s => Buffer.from(s, "base64"));
  const cipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(encrypted), cipher.final()]).toString("utf8");
}
module.exports = { tokenHash, encryptToken, decryptToken };
