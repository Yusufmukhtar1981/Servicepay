const { v2: cloudinary } = require("cloudinary");
const crypto = require("node:crypto");
const net = require("node:net");

const ALLOWED_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const ALLOWED_VIDEO_MIME = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_VIDEO_BYTES = 30 * 1024 * 1024; // 30 MB
const MAX_PROPERTY_IMAGES = 10;

const mediaError = (message, statusCode = 400, code = "INVALID_PROPERTY_MEDIA") =>
  Object.assign(new Error(message), { statusCode, code });

function isCloudinaryConfigured() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY || process.env.CLOUD_API_KEY;
  const apiSecret =
    process.env.CLOUDINARY_API_SECRET || process.env.CLOUD_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) return false;
  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true,
  });
  return true;
}

function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "png";
  }
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

function detectVideoMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // MP4 / MOV: 'ftyp' at byte offset 4
  if (buf.subarray(4, 8).toString("ascii") === "ftyp") return "mp4";
  // WebM / EBML: 1A 45 DF A3
  if (
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return "webm";
  }
  return null;
}

function isSafeHttpsUrl(value) {
  try {
    const u = new URL(String(value || "").trim());
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== "443") return false;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host)) return false;
    if (/(^localhost$|\.localhost$|\.local$|\.internal$)/i.test(host)) {
      return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function validateImageFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw mediaError("Select a valid property image file.");
  }
  if (file.buffer.length > MAX_IMAGE_BYTES) {
    throw mediaError("Property images must be 5 MB or smaller.");
  }
  const mime = String(file.mimetype || "").toLowerCase().trim();
  if (!ALLOWED_IMAGE_MIME.has(mime)) {
    throw mediaError("Only JPEG, PNG, and WEBP property images are allowed.");
  }
  const magic = detectImageMagic(file.buffer);
  if (!magic) {
    throw mediaError(
      "Invalid image file signature. Upload a genuine JPEG, PNG, or WEBP photo."
    );
  }
  return magic;
}

function validateVideoFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw mediaError("Select a valid property video file.");
  }
  if (file.buffer.length > MAX_VIDEO_BYTES) {
    throw mediaError("Property video tours must be 30 MB or smaller.");
  }
  const mime = String(file.mimetype || "").toLowerCase().trim();
  if (!ALLOWED_VIDEO_MIME.has(mime)) {
    throw mediaError("Only MP4, MOV, and WEBM property videos are allowed.");
  }
  const magic = detectVideoMagic(file.buffer);
  if (!magic) {
    throw mediaError(
      "Invalid video file signature. Upload a genuine MP4, MOV, or WEBM video."
    );
  }
  return magic;
}

function uploadBufferToCloudinary(buffer, options) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (err, result) => {
      if (err) return reject(err);
      return resolve(result);
    });
    stream.end(buffer);
  });
}

async function uploadPropertyImage({ file, userId, folderSuffix = "listings" }) {
  validateImageFile(file);
  if (!isCloudinaryConfigured()) {
    throw mediaError(
      "Property image storage is not configured on this server.",
      503,
      "MEDIA_STORAGE_UNAVAILABLE"
    );
  }
  const safeUserId = String(userId || "").replace(/[^a-f0-9]/gi, "");
  const publicId = `prop_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const result = await uploadBufferToCloudinary(file.buffer, {
    folder: `servicepay/properties/${folderSuffix}/${safeUserId}`,
    public_id: publicId,
    resource_type: "image",
    overwrite: false,
    transformation: [{ quality: "auto:good", fetch_format: "auto" }],
  });
  return {
    url: String(result.secure_url || ""),
    publicId: String(result.public_id || ""),
    width: Number(result.width || 0),
    height: Number(result.height || 0),
    bytes: Number(result.bytes || 0),
    format: String(result.format || ""),
  };
}

async function uploadPropertyVideo({ file, userId }) {
  validateVideoFile(file);
  if (!isCloudinaryConfigured()) {
    throw mediaError(
      "Property video storage is not configured on this server.",
      503,
      "MEDIA_STORAGE_UNAVAILABLE"
    );
  }
  const safeUserId = String(userId || "").replace(/[^a-f0-9]/gi, "");
  const publicId = `propvid_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
  const result = await uploadBufferToCloudinary(file.buffer, {
    folder: `servicepay/properties/videos/${safeUserId}`,
    public_id: publicId,
    resource_type: "video",
    overwrite: false,
  });
  return {
    url: String(result.secure_url || ""),
    publicId: String(result.public_id || ""),
    bytes: Number(result.bytes || 0),
    format: String(result.format || ""),
  };
}

function sanitizeImageList(rawImages) {
  if (!Array.isArray(rawImages)) return [];
  if (rawImages.length > MAX_PROPERTY_IMAGES) {
    throw mediaError(
      `A property can have at most ${MAX_PROPERTY_IMAGES} images.`
    );
  }
  const seen = new Set();
  const out = [];
  for (const item of rawImages) {
    const url = typeof item === "string" ? item.trim() : String(item?.url || "").trim();
    if (!url || seen.has(url)) continue;
    if (!isSafeHttpsUrl(url)) {
      throw mediaError("Every property image must be a valid HTTPS URL.");
    }
    seen.add(url);
    out.push({
      url,
      publicId: typeof item === "object" && item ? String(item.publicId || "").trim().slice(0, 260) : "",
      width: typeof item === "object" && item ? Number(item.width || 0) : 0,
      height: typeof item === "object" && item ? Number(item.height || 0) : 0,
      bytes: typeof item === "object" && item ? Number(item.bytes || 0) : 0,
      format: typeof item === "object" && item ? String(item.format || "").trim().slice(0, 20) : "",
    });
  }
  return out;
}

module.exports = {
  ALLOWED_IMAGE_MIME,
  ALLOWED_VIDEO_MIME,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  MAX_PROPERTY_IMAGES,
  isCloudinaryConfigured,
  isSafeHttpsUrl,
  validateImageFile,
  validateVideoFile,
  uploadPropertyImage,
  uploadPropertyVideo,
  sanitizeImageList,
};
