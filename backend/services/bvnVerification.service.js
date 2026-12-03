"use strict";

const crypto = require("node:crypto");
const mongoose = require("mongoose");
const axios = require("axios");
const Verification = require("../models/idVerification.model");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const { postDebit } = require("./ledger.service");

// Preserve the existing BVN price and charge-after-success policy.
const BVN_FEE = 200;
const mask = value => {
  const text = String(value || "");
  return /^\d{11}$/.test(text) ? `*******${text.slice(-4)}` : "***********";
};
const publicRecord = record => {
  const data = record.verificationData?.toObject?.() || record.verificationData || {};
  const identifier = /^\*{7}\d{4}$/.test(record.bvnNumberMasked || "")
    ? record.bvnNumberMasked : mask(record.bvnNumberMasked);
  return {
    _id: record._id, idType: "BVN", status: record.status,
    reference: record.reference, createdAt: record.createdAt,
    amountCharged: record.amountCharged || 0,
    bvnNumberMasked: identifier, idNumberMasked: identifier,
    verificationData: {
      firstName: data.firstName || "", middleName: data.middleName || "",
      lastName: data.lastName || "", fullName: data.fullName || "",
      bvn: identifier,
    },
  };
};

function createBvnHandler({ getConfig, post = (...args) => axios.post(...args) }) {
  const respond = (res, record, balance) => {
    const safe = publicRecord(record);
    const successful = record.status === "SUCCESSFUL";
    if (!successful) return res.status(record.status === "FAILED" ? 400 : 202).json({
      success: false, status: record.status, reference: record.reference,
      verificationId: record._id, amountCharged: safe.amountCharged,
      message: record.status === "FAILED"
        ? "Prembly did not verify this BVN. No wallet charge was made."
        : "BVN verification or payment is pending. Check history; do not start another request.",
    });
    const result = { ...safe.verificationData, idType: "BVN", status: "SUCCESSFUL",
      reference: record.reference, verificationId: record._id,
      maskedIdNumber: safe.bvnNumberMasked, amountCharged: safe.amountCharged,
      createdAt: record.createdAt, walletBalance: balance };
    return res.status(200).json({ success: true, message: "BVN verified successfully.",
      verification: result, data: { ...result, verificationData: safe.verificationData } });
  };
  async function settle(recordId, userId) {
    const session = await mongoose.startSession();
    let record;
    try {
      await session.withTransaction(async () => {
        record = await Verification.findOne({ _id: recordId, userId, idType: "BVN" }).session(session);
        if (record.status !== "PENDING" || record.providerOutcome !== "SUCCESSFUL") return;
        const opening = await User.findOneAndUpdate({
          _id: userId, walletBalance: { $gte: BVN_FEE },
        }, { $inc: { walletBalance: -BVN_FEE } }, { session, returnDocument: "before" });
        if (!opening) return;
        const key = `bvn-verification:${record._id}`;
        const [tx] = await Transaction.create([{
          userId, customerId: userId, amount: BVN_FEE, type: "DEBIT",
          serviceType: "ID_VERIFICATION", status: "SUCCESSFUL",
          reference: record.reference, idempotencyKey: key,
          description: "BVN verification",
          meta: { verificationId: record._id, idType: "BVN", bvnNumberMasked: record.bvnNumberMasked },
        }], { session });
        await postDebit({ userId, amount: BVN_FEE, openingBalance: opening.walletBalance,
          closingBalance: opening.walletBalance - BVN_FEE, service: "ID_VERIFICATION",
          reference: record.reference, idempotencyKey: key, transactionId: tx._id,
          narration: "BVN verification", session });
        record.status = "SUCCESSFUL";
        record.amountCharged = BVN_FEE;
        await record.save({ session });
      });
      return record;
    } finally { await session.endSession(); }
  }
  return async (req, res) => {
    try {
      const userId = req.user?._id || req.user?.id;
      if (!userId) return res.status(401).json({ success: false, message: "Unauthorized." });
      const value = req.body?.bvnNumber ?? req.body?.bvn ?? req.body?.idNumber;
      if (typeof value !== "string" || !/^\d{11}$/.test(value.trim()))
        return res.status(400).json({ success: false, message: "Enter a valid 11-digit BVN." });
      if ((req.body?.consentAccepted ?? req.body?.consent) !== true)
        return res.status(400).json({ success: false, message: "Explicit BVN verification consent is required." });
      const bvn = value.trim();
      const user = await User.findById(userId).select("walletBalance").lean();
      if (!user) return res.status(404).json({ success: false, message: "User not found." });
      const config = getConfig();
      const base = new URL(config.baseUrl);
      if (!config.key || base.protocol !== "https:" || base.hostname !== "api.prembly.com" ||
          base.port || base.username || base.password || base.search || base.hash ||
          !["", "/"].includes(base.pathname))
        return res.status(503).json({ success: false, message: "BVN verification is unavailable." });
      // Use the existing unique reference index; no new collection or index.
      // Derive the same key for all concurrent submissions and process restarts.
      // The full BVN is never persisted or returned.
      const reference = "BVN-" + crypto.createHash("sha256")
        .update(`servicepay-bvn-v1:${userId}:${bvn}`).digest("hex");
      let record = await Verification.findOne({ reference, userId, idType: "BVN" });
      if (!record) {
        // Preserve historical records. Never redispatch an ambiguous legacy request.
        const legacy = await Verification.findOne({ userId, idType: "BVN",
          reference: { $not: /^BVN-[a-f0-9]{64}$/ }, bvnNumberMasked: mask(bvn) });
        if (legacy) {
          if (legacy.status === "SUCCESSFUL" && String(legacy.verificationData?.bvn) === bvn)
            return respond(res, legacy, user.walletBalance);
          return res.status(409).json({ success: false, status: "PENDING",
            message: "An existing BVN record needs review before a new verification. No charge was made." });
        }
        if (user.walletBalance < BVN_FEE)
          return res.status(400).json({ success: false, message: "Insufficient wallet balance for BVN verification." });
        // Require the pre-existing unique constraint before any paid dispatch.
        const indexes = await Verification.collection.indexes();
        if (!indexes.some(index => index.unique === true && index.key.reference === 1 &&
            Object.keys(index.key).length === 1 && !index.partialFilterExpression))
          return res.status(503).json({ success: false, message: "BVN request protection is unavailable." });
        try {
          record = await Verification.create({ userId, idType: "BVN", searchType: "BVN_NUMBER",
            slipType: "BASIC", reference, status: "PENDING", amountCharged: 0,
            bvnNumberMasked: mask(bvn), idNumberMasked: mask(bvn), consentAccepted: true,
            providerOutcome: "UNKNOWN", providerAttemptedAt: new Date() });
        } catch (error) {
          if (error?.code !== 11000) throw error;
          record = await Verification.findOne({ reference, userId, idType: "BVN" });
          if (!record) throw error;
          return respond(res, record, user.walletBalance);
        }
        let response;
        try {
          response = await post(`${base.origin}/api/v1/verification/api/bvn/`, { number: bvn }, {
            headers: { "Content-Type": "application/json", "X-API-Key": config.key },
            timeout: 45000, maxRedirects: 0, maxContentLength: 1024 * 1024,
            maxBodyLength: 4096, validateStatus: () => true,
          });
        } catch (_) { return respond(res, record, user.walletBalance); }
        const body = response.data || {};
        const data = body.data || {};
        const code = String(body.response_code ?? "");
        record.rawResponse = { httpStatus: response.status,
          response_code: /^\d{2}$/.test(code) ? code : "",
          status: typeof body.status === "boolean" ? body.status : null };
        const verified = response.status === 200 && body.status === true && code === "00" &&
          String(data.bvn) === bvn && typeof data.firstName === "string" &&
          data.firstName.trim() && typeof data.lastName === "string" && data.lastName.trim() &&
          !["true", "yes", "1"].includes(String(data.watchListed ?? "").trim().toLowerCase()) &&
          (body.verification?.status == null ||
            String(body.verification.status).trim().toUpperCase() === "VERIFIED");
        if (verified) {
          const clean = text => String(text || "").slice(0, 100);
          record.providerOutcome = "SUCCESSFUL";
          record.verificationData = { firstName: clean(data.firstName),
            middleName: clean(data.middleName), lastName: clean(data.lastName),
            fullName: [data.firstName, data.middleName, data.lastName].filter(Boolean).map(clean).join(" "),
            bvn: mask(bvn) };
        } else if (response.status === 200 && body.status === false && ["01", "07"].includes(code)) {
          record.status = "FAILED";
          record.providerOutcome = "FAILED";
          record.failureReason = "Prembly did not confirm BVN verification.";
        }
        // Unavailable, permission errors and contradictory responses stay pending:
        // no debit, no refund, no automatic paid retry, no identity payload stored.
        await record.save();
      }
      if (record.providerOutcome === "SUCCESSFUL") record = await settle(record._id, userId);
      const current = await User.findById(userId).select("walletBalance").lean();
      return respond(res, record, current?.walletBalance);
    } catch (_) {
      console.error(JSON.stringify({ event: "bvn.verification.unavailable" }));
      return res.status(503).json({ success: false,
        message: "Unable to complete BVN verification. Check history before retrying." });
    }
  };
}

function createBvnHistoryHandler(single = false) {
  return async (req, res) => {
    try {
      const userId = req.user?._id || req.user?.id;
      if (!userId) return res.status(401).json({ success: false, message: "Unauthorized." });
      if (single && !mongoose.isValidObjectId(req.params?.id))
        return res.status(404).json({ success: false, message: "BVN record not found." });
      const filter = { userId, idType: "BVN", ...(single ? { _id: req.params.id } : {}) };
      const selection = "_id status reference createdAt amountCharged bvnNumberMasked verificationData.firstName verificationData.middleName verificationData.lastName verificationData.fullName";
      const records = single ? await Verification.findOne(filter).select(selection)
        : await Verification.find(filter).select(selection).sort({ createdAt: -1 }).limit(50);
      if (single && !records) return res.status(404).json({ success: false, message: "BVN record not found." });
      return res.status(200).json({ success: true, data: single ? publicRecord(records) : records.map(publicRecord) });
    } catch (_) {
      return res.status(503).json({ success: false, message: "BVN history is unavailable." });
    }
  };
}
module.exports = { BVN_FEE, createBvnHandler, createBvnHistoryHandler };
