"use strict";

const crypto = require("node:crypto");
const User = require("../models/user.model");
const fincraAdapter = require("../services/virtualAccountProviders/fincra.adapter");
const paystackAdapter = require("../services/virtualAccountProviders/paystack.adapter");
const {
  settleVerifiedVirtualAccountDeposit,
} = require("../services/virtualAccountProviders/depositSettlement.service");
const { safeLogProviderFailure } = require("../services/virtualAccountProviders/errors");

function getHeader(req, names) {
  const headers = req?.headers || {};
  for (const name of names) {
    const val = headers[name.toLowerCase()] || headers[name];
    if (val) return String(Array.isArray(val) ? val[0] : val).trim();
  }
  return "";
}

function getRawBody(req) {
  if (Buffer.isBuffer(req?.rawBody)) return req.rawBody;
  if (typeof req?.rawBody === "string" && req.rawBody.length > 0) {
    return Buffer.from(req.rawBody, "utf8");
  }
  return null;
}

function deriveEventKey(provider, eventType, primaryId, rawBody) {
  if (primaryId) return `${provider}:${eventType}:${primaryId}`;
  const digest = crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 32);
  return `${provider}:${eventType}:${digest}`;
}

/**
 * POST /api/virtual-accounts/webhook/fincra
 * Separate secure Fincra webhook endpoint.
 * 1. Verifies HMAC-SHA512 `signature` header against raw bytes.
 * 2. Confirms every collection.successful deposit via Fincra's verification API.
 * 3. Credits wallet atomically with strict idempotency.
 */
exports.handleFincraWebhook = async (req, res) => {
  const rawBody = getRawBody(req);
  const signature = getHeader(req, ["signature", "x-fincra-signature"]);

  if (!rawBody) {
    safeLogProviderFailure("virtual_account.webhook.rejected", "FINCRA", {
      statusCode: 401,
      message: "RAW_BODY_UNAVAILABLE",
    });
    return res.status(401).json({
      success: false,
      message: "Invalid Fincra webhook signature.",
    });
  }

  const sigCheck = fincraAdapter.verifyWebhookSignature(rawBody, signature);
  if (!sigCheck.valid) {
    safeLogProviderFailure("virtual_account.webhook.rejected", "FINCRA", {
      statusCode: 401,
      message: sigCheck.reason,
    });
    return res.status(401).json({
      success: false,
      message: "Invalid Fincra webhook signature.",
    });
  }

  const payload = req.body && typeof req.body === "object" ? req.body : {};
  const eventType = String(payload.event || "").trim().toLowerCase();
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};

  if (eventType !== "collection.successful") {
    return res.status(200).json({
      success: true,
      ignored: true,
      message: "Event acknowledged.",
    });
  }

  const reference = String(data.reference || "").trim();
  if (!reference) {
    return res.status(400).json({
      success: false,
      message: "Missing collection reference.",
    });
  }

  try {
    // NEVER credit a wallet from an unverified webhook alone.
    const verifiedPayment = await fincraAdapter.verifyCollectionPayment(reference);

    // Preserve webhook's virtualAccount ID if verification response omits it
    if (!verifiedPayment.virtualAccountId && data.virtualAccount) {
      verifiedPayment.virtualAccountId = String(
        data.virtualAccount?._id || data.virtualAccount
      ).trim();
    }

    const eventKey = deriveEventKey(
      "FINCRA",
      eventType,
      String(data.sessionId || reference),
      rawBody
    );

    const outcome = await settleVerifiedVirtualAccountDeposit({
      provider: "FINCRA",
      eventKey,
      eventType,
      paymentReference: verifiedPayment.reference || reference,
      verifiedPayment,
      rawPayload: rawBody,
      signature,
      parsedPayload: {
        event: eventType,
        reference,
        status: data.status || null,
        currency: data.destinationCurrency || data.sourceCurrency || null,
      },
    });

    if (outcome.status === "VERIFICATION_FAILED" || outcome.status === "INVALID_PAYMENT") {
      return res.status(422).json({
        success: false,
        message: "Deposit could not be confirmed by Fincra verification API.",
      });
    }

    if (outcome.status === "CUSTOMER_NOT_RESOLVED") {
      return res.status(404).json({
        success: false,
        message: "No active customer virtual account matched this verified deposit.",
      });
    }

    return res.status(200).json({
      success: true,
      status: outcome.status,
      credited: outcome.credited,
      message: outcome.credited
        ? "Wallet funded successfully."
        : "Deposit already processed.",
    });
  } catch (error) {
    safeLogProviderFailure("virtual_account.webhook.failed", "FINCRA", error, {
      reference,
    });
    return res.status(error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 503).json({
      success: false,
      message: "Unable to process Fincra webhook right now.",
    });
  }
};

/**
 * POST /api/virtual-accounts/webhook/paystack
 * Separate secure Paystack Dedicated Virtual Account webhook endpoint.
 * 1. Verifies HMAC-SHA512 `x-paystack-signature` header against raw bytes.
 * 2. Handles `customeridentification.success` / `failed` compliance webhooks.
 * 3. Confirms every `charge.success` (dedicated_nuban) via Paystack's Verify Transaction API.
 * 4. Credits wallet atomically with strict idempotency.
 */
exports.handlePaystackWebhook = async (req, res) => {
  const rawBody = getRawBody(req);
  const signature = getHeader(req, ["x-paystack-signature"]);

  if (!rawBody) {
    safeLogProviderFailure("virtual_account.webhook.rejected", "PAYSTACK", {
      statusCode: 401,
      message: "RAW_BODY_UNAVAILABLE",
    });
    return res.status(401).json({
      success: false,
      message: "Invalid Paystack webhook signature.",
    });
  }

  const sigCheck = paystackAdapter.verifyWebhookSignature(rawBody, signature);
  if (!sigCheck.valid) {
    safeLogProviderFailure("virtual_account.webhook.rejected", "PAYSTACK", {
      statusCode: 401,
      message: sigCheck.reason,
    });
    return res.status(401).json({
      success: false,
      message: "Invalid Paystack webhook signature.",
    });
  }

  const payload = req.body && typeof req.body === "object" ? req.body : {};
  const eventType = String(payload.event || "").trim().toLowerCase();
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};

  // Handle asynchronous Paystack customer validation results for financial services compliance.
  if (
    eventType === "customeridentification.success" ||
    eventType === "customeridentification.failed"
  ) {
    const email = String(data.email || "").trim().toLowerCase();
    const customerCode = String(data.customer_code || "").trim();
    const validationStatus =
      eventType === "customeridentification.success" ? "VERIFIED" : "FAILED";

    if (email || customerCode) {
      const target = await User.findOne({
        role: "CUSTOMER",
        $or: [
          ...(email ? [{ email }] : []),
          ...(customerCode ? [{ "virtualAccount.providerCustomerId": customerCode }] : []),
        ],
      })
        .select("_id virtualAccount.provider virtualAccount.accountNumber")
        .lean();

      if (target) {
        const hasOtherProviderAccount =
          Boolean(target.virtualAccount?.accountNumber) &&
          String(target.virtualAccount?.provider || "").toUpperCase() !== "PAYSTACK";

        const updateFields = {
          "virtualAccount.paystackValidationStatus": validationStatus,
        };
        if (customerCode && !hasOtherProviderAccount) {
          updateFields["virtualAccount.providerCustomerId"] = customerCode;
        }
        await User.updateOne({ _id: target._id }, { $set: updateFields });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Customer identification status recorded.",
    });
  }

  if (eventType !== "charge.success") {
    return res.status(200).json({
      success: true,
      ignored: true,
      message: "Event acknowledged.",
    });
  }

  const channel = String(data.channel || "").trim().toLowerCase();
  if (channel && channel !== "dedicated_nuban") {
    return res.status(200).json({
      success: true,
      ignored: true,
      message: "Non-DVA charge event ignored by virtual account webhook.",
    });
  }

  const reference = String(data.reference || "").trim();
  if (!reference) {
    return res.status(400).json({
      success: false,
      message: "Missing transaction reference.",
    });
  }

  try {
    // NEVER credit a wallet from an unverified webhook alone.
    const verifiedPayment = await paystackAdapter.verifyTransactionPayment(reference);

    const eventKey = deriveEventKey(
      "PAYSTACK",
      eventType,
      String(data.id || reference),
      rawBody
    );

    const outcome = await settleVerifiedVirtualAccountDeposit({
      provider: "PAYSTACK",
      eventKey,
      eventType,
      paymentReference: verifiedPayment.reference || reference,
      verifiedPayment,
      rawPayload: rawBody,
      signature,
      parsedPayload: {
        event: eventType,
        reference,
        channel: verifiedPayment.channel,
        currency: verifiedPayment.currency,
      },
    });

    if (outcome.status === "VERIFICATION_FAILED" || outcome.status === "INVALID_PAYMENT") {
      return res.status(422).json({
        success: false,
        message: "Deposit could not be confirmed by Paystack verification API.",
      });
    }

    if (outcome.status === "CUSTOMER_NOT_RESOLVED") {
      return res.status(404).json({
        success: false,
        message: "No active customer virtual account matched this verified deposit.",
      });
    }

    return res.status(200).json({
      success: true,
      status: outcome.status,
      credited: outcome.credited,
      message: outcome.credited
        ? "Wallet funded successfully."
        : "Deposit already processed.",
    });
  } catch (error) {
    const isMongoError =
      error?.name === "MongoServerError" ||
      error?.name === "MongoNetworkError" ||
      /cannot create a new collection|too many namespaces|collection limit/i.test(
        String(error?.message || "")
      );
    if (isMongoError) {
      console.error(
        JSON.stringify({
          event: "virtual_account.webhook.db_failed",
          provider: "PAYSTACK",
          reference,
          errorName: error?.name || "MongoError",
          errorCode: error?.code || null,
          category: /cannot create a new collection|too many namespaces|collection limit/i.test(
            String(error?.message || "")
          )
            ? "DB_COLLECTION_LIMIT"
            : "DATABASE_WRITE_FAILED",
        })
      );
    } else {
      safeLogProviderFailure("virtual_account.webhook.failed", "PAYSTACK", error, {
        reference,
      });
    }
    return res.status(error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 503).json({
      success: false,
      message: "Unable to process Paystack webhook right now.",
    });
  }
};
