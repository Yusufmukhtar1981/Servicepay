const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Event = require("../models/securewaveWebhook.model");
const User = require("../models/user.model");
const { handleVirtualAccountWebhook } = require("./securewaveWebhook.controller");
const { extractWebhookData } = require("../services/securewaveDepositPayload.service");
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const text = value => String(value || "").trim();
const statuses = new Set(["RECEIVED", "PROCESSING", "PROCESSED", "FAILED", "IGNORED"]);
function respond(res, error) {
  return res.status(error.statusCode || 503).json({
    success: false, message: error.statusCode ? error.message : "Deposit records are temporarily unavailable.",
  });
}
// Defense in depth: routes also require live auth, HEAD_OFFICE and permissions.
async function assertHeadOffice(req) {
  if (!req.user?._id) throw fail(401, "Authentication is required.");
  if (req.user.role !== "HEAD_OFFICE") throw fail(403, "Head Office access is required.");
  if (!await User.exists({ _id: req.user._id, role: "HEAD_OFFICE",
    status: "ACTIVE", isDeleted: { $ne: true }, deletedAt: null })) {
    throw fail(403, "An active Head Office account is required.");
  }
}
exports.list = async (req, res) => {
  try {
    await assertHeadOffice(req);
    const page = Math.max(1, Math.min(10000, Number.parseInt(req.query.page, 10) || 1));
    const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 25));
    const filter = {};
    if (req.query.status) {
      if (!statuses.has(req.query.status)) throw fail(400, "Unknown deposit processing status.");
      filter.status = req.query.status;
    }
    if (text(req.query.search)) {
      const regex = new RegExp(text(req.query.search).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ transactionId: regex }, { providerReference: regex }, { accountNumber: regex }];
    }
    const [records, total] = await Promise.all([
      Event.find(filter).select("-receipt").sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit).limit(limit).maxTimeMS(5000).lean(),
      Event.countDocuments(filter).maxTimeMS(5000),
    ]);
    // Legacy failed rows stored the sender's account. Display the receiver from
    // the retained notification without rewriting any historical database row.
    for (const row of records) {
      try { row.deposit = extractWebhookData(row.payload); } catch { row.deposit = null; }
    }
    const numbers = [...new Set(records.map(row => row.deposit?.accountNumber || row.accountNumber).filter(Boolean))];
    const customers = await User.find({ role: "CUSTOMER", "virtualAccount.accountNumber": { $in: numbers } })
      .select("_id fullName virtualAccount.accountNumber").maxTimeMS(5000).lean();
    const byNumber = new Map();
    for (const customer of customers) {
      const number = customer.virtualAccount?.accountNumber;
      byNumber.set(number, byNumber.has(number) ? null : customer);
    }
    return res.json({
      success: true,
      deposits: records.map(row => ({
        id: row._id, customerName: byNumber.get(row.deposit?.accountNumber || row.accountNumber)?.fullName || "Unmatched or ambiguous account",
        amount: row.amount, fees: row.fees, settlementAmount: row.settlementAmount,
        walletCreditedAmount: row.walletCreditedAmount,
        virtualAccountNumber: row.deposit?.accountNumber || row.accountNumber,
        providerReference: row.deposit?.providerReference || row.providerReference,
        reference: row.transactionId, status: row.status,
        providerStatus: row.transactionStatus || row.notificationStatus,
        currency: row.currency, receivedAt: row.createdAt, processedAt: row.processedAt,
        // Historical errors may contain unsafe provider content; do not echo it.
        errorCategory: row.status !== "FAILED" ? null :
          /customer matches|customer details/i.test(row.failureReason || "") ? "CUSTOMER_MAPPING_FAILED" :
          /currency/i.test(row.failureReason || "") ? "UNSUPPORTED_CURRENCY" :
          /reference|identity/i.test(row.failureReason || "") ? "FINANCIAL_REFERENCE_CONFLICT" : "PROCESSING_FAILED",
        processingMessage: row.status === "FAILED" ?
          "Processing failed. Retry requires a stored, verifiable provider receipt and exact recipient mapping. Historical sender-account display has been corrected using the retained receiver details." :
          row.status === "IGNORED" ? "Not a confirmed successful deposit; no wallet credit authorized." :
          row.status === "PROCESSED" ? "Wallet funding recorded." : "Awaiting completed processing.",
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      recoveryPolicy: "Only original provider-signed successful deposit receipts may be replayed. No manual amounts or destination changes are accepted.",
    });
  } catch (error) { return respond(res, error); }
};
exports.reconcile = async (req, res) => {
  try {
    await assertHeadOffice(req);
    const permissions = (req.staffRole?.permissions || []).map(value => String(value).trim().toLowerCase());
    if (!permissions.includes("finance.reconcile")) throw fail(403, "The finance.reconcile permission is required.");
    const reason = text(req.body?.reason);
    if (reason.length < 10 || reason.length > 500 || req.body?.confirm !== true) {
      throw fail(400, "Confirm the recovery and provide a reason of 10–500 characters.");
    }
    if (!mongoose.isValidObjectId(req.params.id)) throw fail(400, "Invalid deposit ID.");
    const event = await Event.findById(req.params.id).select("+receipt").lean();
    if (!event) throw fail(404, "Deposit record not found.");
    if (event.status === "PROCESSED") return res.json({ success: true, message: "Deposit is already processed. No additional credit was made." });
    const receipt = event.receipt;
    if (!receipt?.rawPayload || !receipt?.signature || !receipt?.verifiedAt) {
      throw fail(409, "Original signed provider receipt is unavailable. SecureWave must redeliver the confirmed deposit; manual replay of unsigned historical payloads is blocked.");
    }
    if (crypto.createHash("sha256").update(receipt.rawPayload).digest("hex") !== receipt.digest) {
      throw fail(409, "Stored provider receipt integrity check failed.");
    }
    const payload = JSON.parse(receipt.rawPayload);
    const data = extractWebhookData(payload);
    if (data.transactionId !== event.transactionId) throw fail(409, "Stored provider reference does not match this deposit.");
    if (!["successful", "success", "completed", "complete", "approved", "paid", "payment_successful", "payment successful"]
      .includes(data.transactionStatus || data.notificationStatus)) {
      throw fail(409, "This provider receipt does not confirm a successful deposit.");
    }
    // Reuses the real HMAC verification and exact same atomic wallet/ledger path.
    // The request accepts no destination, amount, status or replacement signature.
    return await handleVirtualAccountWebhook({
      headers: { "x-signature": receipt.signature },
      rawBody: Buffer.from(receipt.rawPayload), body: payload,
      fundingReconciliationActor: { id: req.user._id, reason },
    }, res);
  } catch (error) { return respond(res, error); }
};
