const crypto = require("node:crypto");
const { imageUrls, isSafeImageUrl } = require("./marketplaceImage.service");

const REVIEW_FIELDS = [
  "title", "description", "category", "price", "imageUrl", "imageUrls",
  "sku", "brand", "condition", "weight", "state", "lga",
];
const PROTECTED_FIELDS = [
  "status", "featured", "merchant", "merchantName", "branchId", "review",
  "reviewRevision", "imageDetails", "reviewedBy", "reviewedAt", "approvedBy",
  "approvedAt", "rejectionReason", "__v",
];
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
function assertMerchantFields(body) {
  if (PROTECTED_FIELDS.some((field) => Object.hasOwn(body, field)))
    throw fail("Approval, ownership and review fields can only be changed by authorized reviewers.");
}
function revisionFilter(revision) {
  return revision === 0 ? { $or: [{ reviewRevision: 0 }, { reviewRevision: { $exists: false } }] } :
    { reviewRevision: revision };
}
function requireRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw fail("Reload this product before submitting a review or changes.", 409);
  return value;
}
const contentChanged = (previous, next) =>
  REVIEW_FIELDS.some((key) => JSON.stringify(previous[key] ?? "") !== JSON.stringify(next[key] ?? ""));
const contentDigest = (product) => crypto.createHash("sha256")
  .update(JSON.stringify(REVIEW_FIELDS.map((key) => [key, product[key] ?? ""]))).digest("hex");

function serializeProduct(product, { includeReview = false } = {}) {
  const value = product?.toObject ? product.toObject() : { ...product };
  const urls = imageUrls(value).filter(isSafeImageUrl);
  const output = { ...value, imageUrl: urls[0] || "", imageUrls: urls,
    imageDetails: (value.imageDetails || []).filter((image) => urls.includes(image.url)),
    inStock: Number(value.stock || 0) > 0 };
  if (includeReview) {
    output.reviewRevision = Number.isSafeInteger(value.reviewRevision) ? value.reviewRevision : 0;
    output.review = value.review || null;
  } else {
    delete output.review;
    delete output.reviewRevision;
  }
  return output;
}
module.exports = { assertMerchantFields, revisionFilter, requireRevision,
  contentChanged, contentDigest, serializeProduct };
