const { v2: cloudinary } = require("cloudinary");
const crypto = require("node:crypto");
const net = require("node:net");
const jwt = require("jsonwebtoken");

const SUPPORTED_MARKETPLACE_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);
const MAX_MARKETPLACE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_MARKETPLACE_IMAGES = 6;
const imageError = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode, code: "INVALID_PRODUCT_IMAGE" });

const isSafeImageUrl = (value) => {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && !url.username && !url.password &&
      (!url.port || url.port === "443") && !url.hash && !net.isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
      !/(^localhost$|\.localhost$|\.local$|\.internal$)/i.test(url.hostname);
  } catch (_) { return false; }
};

const imageUrls = (product = {}) => [...new Set([
  product.imageUrl,
  ...(Array.isArray(product.imageUrls) ? product.imageUrls : []),
].filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim()))];

const receiptKey = () => {
  if (!process.env.JWT_SECRET) throw imageError("Image upload confirmation is unavailable.", 503);
  // Domain separation prevents an image receipt from being usable as an auth JWT.
  return crypto.createHmac("sha256", process.env.JWT_SECRET)
    .update("ServicePay:marketplace-image-upload:v1").digest();
};

function ownedPublicId(url, userId) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUD_NAME;
  if (!cloudName) throw imageError("Marketplace image storage is unavailable.", 503);
  if (!isSafeImageUrl(url)) throw imageError("Use a secure product image uploaded by your store.");
  const parsed = new URL(url);
  const parts = parsed.pathname.match(/^\/([^/]+)\/image\/upload\/v\d+\/(.+)\.(?:jpe?g|png|webp)$/);
  if (parsed.hostname !== "res.cloudinary.com" || parsed.search || !parts ||
      parts[1] !== cloudName || !parts[2].startsWith(`servicepay/marketplace/products/${userId}/`) ||
      !/^servicepay\/marketplace\/products\/[a-f\d]{24}\/[a-z\d_-]+$/i.test(parts[2])) {
    throw imageError("This photo is not an owned Marketplace upload. Upload it through your store.");
  }
  return parts[2];
}

function confirmedImage(result, userId) {
  const url = String(result?.secure_url || "");
  const publicId = ownedPublicId(url, userId);
  if (result.public_id !== publicId || (result.resource_type && result.resource_type !== "image") ||
      (result.type && result.type !== "upload") ||
      !["jpg", "jpeg", "png", "webp"].includes(result.format) ||
      !Number.isInteger(result.width) || result.width < 1 ||
      !Number.isInteger(result.height) || result.height < 1 ||
      !Number.isInteger(result.bytes) || result.bytes < 1) {
    throw imageError("Product image storage did not confirm valid image metadata.", 502);
  }
  return { url, publicId, width: result.width, height: result.height,
    bytes: result.bytes, format: result.format };
}

function imageReceipt(image, userId) {
  return jwt.sign({ purpose: "marketplace-image-upload", owner: String(userId), image },
    receiptKey(), { algorithm: "HS256", issuer: "ServicePayMarketplace",
      audience: "marketplace-product-image", expiresIn: "30d" });
}

async function resolveProductImages({ body = {}, existing, userId }) {
  for (const field of ["imageUrls", "images", "imageUploads"]) {
    if (body[field] !== undefined && !Array.isArray(body[field]))
      throw imageError(`${field} must be an array.`);
  }
  const previous = imageUrls(existing);
  const candidates = body.imageUrls !== undefined ? body.imageUrls :
    body.images !== undefined ? body.images :
      body.imageUrl !== undefined ? [body.imageUrl] : previous;
  if (candidates.length > Math.max(MAX_MARKETPLACE_IMAGES, previous.length) ||
      (body.imageUploads || []).length > MAX_MARKETPLACE_IMAGES)
    throw imageError(`Use at most ${MAX_MARKETPLACE_IMAGES} product photos.`);
  if (candidates.some((v) => typeof v !== "string" || !v.trim() ||
      v.length > 2000 || !isSafeImageUrl(v.trim())))
    throw imageError("Every product photo must have a valid secure image reference.");
  const urls = [...new Set(candidates.map((v) => v.trim()))];
  if (!urls.length) throw imageError("Add at least one product photo.");
  const details = [];
  for (const url of urls) {
    // Unchanged references belong to this already-authorized product, including
    // valid legacy single-image records. No batch rewrite or remote fetch.
    if (previous.includes(url)) {
      const detail = existing?.imageDetails?.find((d) => d.url === url);
      if (detail) details.push(typeof detail.toObject === "function" ? detail.toObject() : detail);
      continue;
    }
    const publicId = ownedPublicId(url, userId);
    const upload = (body.imageUploads || []).find((v) => v?.imageUrl === url);
    if (upload?.uploadToken) {
      let receipt;
      try {
        receipt = jwt.verify(upload.uploadToken, receiptKey(), {
          algorithms: ["HS256"], issuer: "ServicePayMarketplace", audience: "marketplace-product-image",
        });
      } catch (_) { throw imageError("The photo upload confirmation is invalid or expired. Upload this photo again."); }
      if (receipt.purpose !== "marketplace-image-upload" || receipt.owner !== String(userId) ||
          receipt.image?.url !== url || receipt.image?.publicId !== publicId)
        throw imageError("The photo upload confirmation does not belong to this store.");
      details.push(receipt.image);
    } else {
      // Compatibility for installed clients that only send the URL returned by
      // the existing upload endpoint. Verify actual ownership/existence with
      // Cloudinary rather than trusting a guessed public ID.
      configureCloudinary();
      let resource;
      try {
        resource = await cloudinary.api.resource(publicId, { resource_type: "image", type: "upload" });
      } catch (error) {
        throw imageError(error?.http_code === 404 ? "This product photo no longer exists. Upload it again." :
          "Product photo ownership could not be verified. Please retry.", error?.http_code === 404 ? 400 : 503);
      }
      const image = confirmedImage(resource, userId);
      if (image.url !== url) throw imageError("Use the original secure photo URL returned by storage.");
      details.push(image);
    }
  }
  return { imageUrl: urls[0], imageUrls: urls, imageDetails: details };
}

const getMarketplaceImageMimeType = (file = {}) => {
  const declaredMime = String(file.mimetype || "").toLowerCase();

  if (SUPPORTED_MARKETPLACE_IMAGE_TYPES.has(declaredMime)) {
    return declaredMime === "image/jpg" ? "image/jpeg" : declaredMime;
  }

  if (declaredMime === "application/octet-stream") {
    const extension = String(file.originalname || "")
      .split(".")
      .pop()
      .toLowerCase();

    if (["jpg", "jpeg"].includes(extension)) return "image/jpeg";
    if (extension === "png") return "image/png";
    if (extension === "webp") return "image/webp";
  }

  return "";
};

const configureCloudinary = () => {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY || process.env.API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET || process.env.API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    const error = new Error("Marketplace image storage is not configured.");
    error.code = "STORAGE_UNAVAILABLE";
    throw error;
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true,
  });
};

const hasSupportedMarketplaceImageSignature = (buffer, mimeType) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;

  const isJpeg =
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff;
  const isPng =
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isWebp =
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP";

  return (
    (mimeType === "image/jpeg" && isJpeg) ||
    (mimeType === "image/png" && isPng) ||
    (mimeType === "image/webp" && isWebp)
  );
};

const uploadMarketplaceProductImage = async ({ buffer, userId }) => {
  configureCloudinary();

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: `servicepay/marketplace/products/${userId}`,
        resource_type: "image",
        type: "upload",
        overwrite: false,
        transformation: [
          {
            width: 2000,
            height: 2000,
            crop: "limit",
            quality: "auto",
            fetch_format: "auto",
          },
        ],
      },
      (error, result) => (error ? reject(error) : resolve(result)),
    );

    stream.end(buffer);
  });
};

module.exports = {
  MAX_MARKETPLACE_IMAGES,
  isSafeImageUrl,
  imageUrls,
  confirmedImage,
  imageReceipt,
  resolveProductImages,
  SUPPORTED_MARKETPLACE_IMAGE_TYPES,
  MAX_MARKETPLACE_IMAGE_BYTES,
  getMarketplaceImageMimeType,
  hasSupportedMarketplaceImageSignature,
  uploadMarketplaceProductImage,
};