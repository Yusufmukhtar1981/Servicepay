const axios = require("axios");
const mongoose = require("mongoose");

const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const { postCredit } = require("../services/ledger.service");
const paystackAdapter = require("../services/virtualAccountProviders/paystack.adapter");
const {
  resolveUniqueCustomer,
  settleVerifiedVirtualAccountDeposit,
} = require("../services/virtualAccountProviders/depositSettlement.service");
const {
  handlePaystackWebhook: handlePaystackDvaWebhook,
} = require("./virtualAccountWebhooks.controller");

const ownedFunding = (record, userId) => record &&
  String(record.customerId) === String(userId) &&
  record.serviceType === "WALLET_FUNDING" && record.provider === "PAYSTACK" &&
  record.status === "SUCCESSFUL" && record.refunded !== true && !record.refundedAt;

const existingFundingResponse = async (res, record, userId) => {
  if (!ownedFunding(record, userId)) {
    return res.status(409).json({ success: false,
      message: "This funding reference requires reconciliation. Do not submit another payment." });
  }
  const user = await User.findById(userId).select("walletBalance");
  return res.status(200).json({ success: true, alreadyProcessed: true,
    message: "This wallet funding payment has already been processed.",
    walletBalance: user?.walletBalance || 0, amount: record.amount, reference: record.reference });
};

const PAYSTACK_BASE_URL = "https://api.paystack.co";

const getRawBody = (req) => {
  if (Buffer.isBuffer(req?.rawBody)) return req.rawBody;
  if (typeof req?.rawBody === "string" && req.rawBody.length > 0) {
    return Buffer.from(req.rawBody, "utf8");
  }
  return null;
};

const getPaystackSignature = (req) => {
  const headers = req?.headers || {};
  const val = headers["x-paystack-signature"] || headers["X-Paystack-Signature"];
  return String(Array.isArray(val) ? val[0] : val || "").trim();
};

const isDvaPayload = (data) => {
  if (!data || typeof data !== "object") return false;
  const channel = String(data.channel || "").trim().toLowerCase();
  if (channel === "dedicated_nuban") return true;
  const hasReceiverAccount = Boolean(
    String(
      data.authorization?.receiver_bank_account_number ||
        data.metadata?.receiver_account_number ||
        ""
    ).trim()
  );
  const purpose = String(data.metadata?.purpose || "").trim().toUpperCase();
  return hasReceiverAccount && purpose !== "WALLET_FUNDING";
};

const getSecretKey = () => {
  const secretKey = String(
    process.env.PAYSTACK_SECRET_KEY || ""
  ).trim();

  if (!secretKey.startsWith("sk_")) {
    throw new Error(
      "PAYSTACK_SECRET_KEY is missing or invalid."
    );
  }

  return secretKey;
};

const getUserId = (req) => {
  return (
    req.user?._id?.toString() ||
    req.user?.id?.toString() ||
    ""
  );
};

exports.initializePayment = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const user = await User.findById(userId).select(
      "email fullName phone status"
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User account was not found.",
      });
    }

    if (user.status !== "ACTIVE") {
      return res.status(403).json({
        success: false,
        message: "This account is not active.",
      });
    }

    if (!user.email) {
      return res.status(400).json({
        success: false,
        message:
          "Please add an email address to your account before funding your wallet.",
      });
    }

    const amount = Number(req.body.amount);

    if (!Number.isFinite(amount)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid funding amount.",
      });
    }

    if (amount < 100) {
      return res.status(400).json({
        success: false,
        message:
          "The minimum wallet funding amount is ₦100.",
      });
    }

    const funding = require("../services/businessNetwork.funding");
    const fundingPolicy = await funding.policy(req.user);
    let amountInKobo;
    try {
      amountInKobo = funding.validateAmount(amount, fundingPolicy.minimumKobo);
    } catch (error) {
      return res.status(error.status || 400).json({
        success: false, code: error.code, message: error.message,
        minimumKobo: fundingPolicy.minimumKobo,
      });
    }
    const secretKey = getSecretKey();

    /*
     * Paystack zai mayar da customer zuwa wannan URL
     * bayan payment ya kammala.
     *
     * Idan PAYSTACK_CALLBACK_URL yana Render,
     * za a yi amfani da shi.
     *
     * Idan babu shi, zai koma ServicePay homepage
     * maimakon nuna 404.
     */
    const callbackUrl = String(
      process.env.PAYSTACK_CALLBACK_URL ||
        "https://servicepay.ng/"
    ).trim();

    const requestBody = {
      email: user.email.trim().toLowerCase(),
      amount: amountInKobo,
      currency: "NGN",
      callback_url: callbackUrl,

      metadata: {
        userId,
        purpose: "WALLET_FUNDING",
        customerName: user.fullName || "",
        customerPhone: user.phone || "",
        expectedAmount: amount,
      },
    };

    const paystackResponse = await axios.post(
      `${PAYSTACK_BASE_URL}/transaction/initialize`,
      requestBody,
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          "Content-Type": "application/json",
        },
        timeout: 30000,
      }
    );

    const paymentData = paystackResponse.data?.data;

    if (
      !paymentData?.authorization_url ||
      !paymentData?.reference
    ) {
      return res.status(502).json({
        success: false,
        message:
          "Paystack did not return valid payment information.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Payment initialized successfully.",
      authorizationUrl: paymentData.authorization_url,
      accessCode: paymentData.access_code,
      reference: paymentData.reference,
      amount,
      callbackUrl,
    });
  } catch (error) {
    console.error(
      "Paystack initialize error:",
      error.response?.data || error.message
    );

    return res
      .status(error.response?.status || 500)
      .json({
        success: false,
        message:
          error.response?.data?.message ||
          error.message ||
          "Unable to initialize wallet funding.",
      });
  }
};

const fetchVerifiedPaystackPayment = async (reference) => {
  const secretKey = getSecretKey();
  const paystackResponse = await axios.get(
    `${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: {
        Authorization: `Bearer ${secretKey}`,
      },
      timeout: 30000,
    }
  );
  return paystackResponse.data?.data || null;
};

/**
 * Verifies a Paystack WALLET_FUNDING payment directly against Paystack's Verify API
 * and credits the customer's wallet atomically with strict idempotency.
 * Shared by POST /api/paystack/verify, GET /api/paystack/callback, and POST /api/paystack/webhook.
 */
const settlePaystackWalletFunding = async ({
  reference,
  expectedUserId = null,
  requirePurposeForServerEvent = false,
}) => {
  const cleanRef = String(reference || "").trim();
  if (!cleanRef) {
    return {
      ok: false,
      statusCode: 400,
      message: "Payment reference is required.",
    };
  }

  const previouslyProcessed = await Transaction.findOne({ reference: cleanRef });
  if (previouslyProcessed) {
    const ownerId = expectedUserId || String(previouslyProcessed.customerId || "");
    if (!ownedFunding(previouslyProcessed, ownerId)) {
      return {
        ok: false,
        statusCode: 409,
        message:
          "This funding reference requires reconciliation. Do not submit another payment.",
      };
    }
    const user = await User.findById(ownerId).select("walletBalance");
    return {
      ok: true,
      statusCode: 200,
      alreadyProcessed: true,
      credited: false,
      message: "This wallet funding payment has already been processed.",
      walletBalance: user?.walletBalance || 0,
      amount: previouslyProcessed.amount,
      reference: previouslyProcessed.reference,
    };
  }

  const payment = await fetchVerifiedPaystackPayment(cleanRef);
  if (!payment) {
    return {
      ok: false,
      statusCode: 502,
      message: "Paystack did not return payment information.",
    };
  }

  // If Paystack's verified record reveals this is a Dedicated Virtual Account deposit:
  if (isDvaPayload(payment)) {
    if (!expectedUserId) {
      return {
        ok: false,
        routeToDva: true,
        payment,
      };
    }
    const receiverAccountNumber = String(
      payment.authorization?.receiver_bank_account_number ||
        payment.metadata?.receiver_account_number ||
        ""
    ).trim();
    const { customer: resolvedCustomer } = await resolveUniqueCustomer({
      provider: "PAYSTACK",
      accountNumber: /^\d{10}$/.test(receiverAccountNumber) ? receiverAccountNumber : null,
    });
    if (!resolvedCustomer || String(resolvedCustomer._id) !== String(expectedUserId)) {
      return {
        ok: false,
        statusCode: 403,
        message: "This payment does not belong to the logged-in user.",
      };
    }
    const amountKobo = Number(payment.amount);
    const amountNgn = Number.isFinite(amountKobo) ? Math.round(amountKobo) / 100 : 0;
    const status = String(payment.status || "").trim().toLowerCase();
    const currency = String(payment.currency || "").trim().toUpperCase();
    const verified =
      status === "success" &&
      currency === "NGN" &&
      Number.isFinite(amountKobo) &&
      amountKobo > 0;
    if (!verified) {
      return {
        ok: false,
        statusCode: 400,
        nonSuccess: true,
        message: "The payment was not successful.",
      };
    }
    const outcome = await settleVerifiedVirtualAccountDeposit({
      provider: "PAYSTACK",
      eventKey: `reconcile:paystack:${cleanRef}`,
      eventType: "charge.success",
      paymentReference: String(payment.reference || cleanRef).trim(),
      verifiedPayment: {
        verified: true,
        provider: "PAYSTACK",
        reference: String(payment.reference || cleanRef).trim(),
        status,
        currency,
        channel: "dedicated_nuban",
        amount: amountNgn,
        fees: Number.isFinite(Number(payment.fees)) ? Math.round(Number(payment.fees)) / 100 : 0,
        accountNumber: /^\d{10}$/.test(receiverAccountNumber) ? receiverAccountNumber : null,
        customerCode: String(payment.customer?.customer_code || "").trim() || null,
        rawData: payment,
      },
      rawPayload: JSON.stringify({ source: "verify_api", reference: cleanRef }),
      signature: "verify_api",
      parsedPayload: {
        source: "verify_api",
        reference: cleanRef,
        channel: "dedicated_nuban",
        currency,
      },
    });
    const refreshedUser = await User.findById(expectedUserId).select("walletBalance");
    return {
      ok: true,
      statusCode: 200,
      alreadyProcessed: !outcome.credited,
      credited: outcome.credited,
      message: outcome.credited
        ? `₦${amountNgn.toFixed(2)} was added to your wallet.`
        : "This wallet funding payment has already been processed.",
      walletBalance: refreshedUser?.walletBalance || outcome.walletBalance || 0,
      amount: amountNgn,
      reference: cleanRef,
    };
  }

  if (payment.reference !== cleanRef) {
    return {
      ok: false,
      statusCode: 409,
      message:
        "The verified payment reference does not match the requested payment.",
    };
  }

  if (payment.status !== "success") {
    return {
      ok: false,
      statusCode: 400,
      nonSuccess: true,
      message: "The payment was not successful.",
    };
  }

  if (String(payment.currency || "").toUpperCase() !== "NGN") {
    return {
      ok: false,
      statusCode: 400,
      message: "Unsupported payment currency.",
    };
  }

  const paymentUserId = String(payment.metadata?.userId || "").trim();
  if (!paymentUserId || !mongoose.Types.ObjectId.isValid(paymentUserId)) {
    return {
      ok: false,
      statusCode: expectedUserId ? 403 : 400,
      message: expectedUserId
        ? "This payment does not belong to the logged-in user."
        : "Verified payment is missing a valid ServicePay customer ID.",
    };
  }

  if (expectedUserId && paymentUserId !== String(expectedUserId)) {
    return {
      ok: false,
      statusCode: 403,
      message: "This payment does not belong to the logged-in user.",
    };
  }

  const purpose = String(payment.metadata?.purpose || "").trim();
  if (
    (requirePurposeForServerEvent && purpose !== "WALLET_FUNDING") ||
    (purpose && purpose !== "WALLET_FUNDING")
  ) {
    return {
      ok: false,
      statusCode: 400,
      ignored: requirePurposeForServerEvent,
      message: "This payment was not initialized for wallet funding.",
    };
  }

  const amountKobo = Number(payment.amount);
  const amountPaid = Number.isFinite(amountKobo)
    ? Math.round(amountKobo) / 100
    : NaN;

  if (!Number.isFinite(amountKobo) || amountKobo <= 0 || amountPaid < 100) {
    return {
      ok: false,
      statusCode: 400,
      message: "The paid amount is invalid.",
    };
  }

  const expectedAmount = Number(payment.metadata?.expectedAmount);
  if (
    Number.isFinite(expectedAmount) &&
    Math.abs(expectedAmount - amountPaid) > 0.01
  ) {
    return {
      ok: false,
      statusCode: 400,
      message: "The paid amount does not match the initialized amount.",
    };
  }

  let session;
  let updatedUser;
  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      const duplicateTransaction = await Transaction.findOne({
        reference: cleanRef,
      }).session(session);

      if (duplicateTransaction) {
        const duplicateError = new Error("PAYMENT_ALREADY_PROCESSED");
        duplicateError.code = "PAYMENT_ALREADY_PROCESSED";
        throw duplicateError;
      }

      updatedUser = await User.findOneAndUpdate(
        {
          _id: paymentUserId,
          status: "ACTIVE",
        },
        {
          $inc: {
            walletBalance: amountPaid,
            totalTransactions: 1,
          },
        },
        {
          new: true,
          session,
        }
      );

      if (!updatedUser) {
        throw new Error("User account was not found or is not active.");
      }

      const [fundingTransaction] = await Transaction.create(
        [
          {
            reference: cleanRef,
            customerId: paymentUserId,
            agentId: updatedUser.agentId || null,
            stateManagerId: updatedUser.stateManagerId || null,
            zonalManagerId: updatedUser.zonalManagerId || null,
            serviceType: "WALLET_FUNDING",
            provider: "PAYSTACK",
            amount: amountPaid,
            status: "SUCCESSFUL",
            providerResponse: {
              id: payment.id,
              reference: payment.reference,
              channel: payment.channel,
              currency: payment.currency,
              paidAt: payment.paid_at || payment.paidAt || null,
            },
          },
        ],
        { session }
      );

      const ledgerResult = await postCredit({
        userId: paymentUserId,
        amount: amountPaid,
        openingBalance: updatedUser.walletBalance - amountPaid,
        closingBalance: updatedUser.walletBalance,
        service: "WALLET_FUNDING",
        reference: cleanRef,
        idempotencyKey: `paystack:funding:${cleanRef}`,
        transactionId: fundingTransaction._id,
        narration: "Verified Paystack wallet funding",
        metadata: { walletType: "MAIN", provider: "PAYSTACK" },
        session,
      });

      if (ledgerResult.duplicate) {
        const conflict = new Error("FUNDING_LEDGER_CONFLICT");
        conflict.code = "FUNDING_LEDGER_CONFLICT";
        throw conflict;
      }
    });

    return {
      ok: true,
      statusCode: 200,
      alreadyProcessed: false,
      credited: true,
      message: `₦${amountPaid.toFixed(2)} was added to your wallet.`,
      walletBalance: updatedUser.walletBalance,
      amount: amountPaid,
      reference: cleanRef,
    };
  } catch (error) {
    if (
      error.code === "PAYMENT_ALREADY_PROCESSED" ||
      error.code === 11000 ||
      error.code === "FUNDING_LEDGER_CONFLICT"
    ) {
      const recorded = await Transaction.findOne({ reference: cleanRef });
      const ownerId = expectedUserId || paymentUserId;
      if (!ownedFunding(recorded, ownerId)) {
        return {
          ok: false,
          statusCode: 409,
          message:
            "This funding reference requires reconciliation. Do not submit another payment.",
        };
      }
      const user = await User.findById(ownerId).select("walletBalance");
      return {
        ok: true,
        statusCode: 200,
        alreadyProcessed: true,
        credited: false,
        message: "This wallet funding payment has already been processed.",
        walletBalance: user?.walletBalance || 0,
        amount: recorded.amount,
        reference: recorded.reference,
      };
    }
    throw error;
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

exports.verifyPayment = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const reference = String(
      req.body?.reference ||
        req.body?.trxref ||
        req.query?.reference ||
        req.query?.trxref ||
        ""
    ).trim();

    if (!reference) {
      return res.status(400).json({
        success: false,
        message: "Payment reference is required.",
      });
    }

    const result = await settlePaystackWalletFunding({
      reference,
      expectedUserId: userId,
    });

    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        success: false,
        message: result.message,
      });
    }

    return res.status(200).json({
      success: true,
      alreadyProcessed: result.alreadyProcessed,
      message: result.message,
      walletBalance: result.walletBalance,
      amount: result.amount,
      reference: result.reference,
    });
  } catch (error) {
    console.error(JSON.stringify({ event: "paystack.verification.failed",
      category: error.response ? "PROVIDER_REQUEST_FAILED" : "VERIFICATION_FAILED" }));

    return res
      .status(error.response ? 502 : 500)
      .json({
        success: false,
        message: "Unable to verify the payment. Keep the reference and retry verification, not payment.",
      });
  }
};

/**
 * GET /api/paystack/callback?reference=...
 * Verifies a returning Paystack checkout payment directly with Paystack's Verify API
 * and credits the wallet idempotently if not already credited by webhook.
 */
exports.handleCallback = async (req, res) => {
  const reference = String(
    req.query?.reference || req.query?.trxref || ""
  ).trim();

  if (!reference) {
    return res.status(400).json({
      success: false,
      message: "Payment reference is required.",
    });
  }

  try {
    const result = await settlePaystackWalletFunding({
      reference,
      requirePurposeForServerEvent: true,
    });

    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        success: false,
        message: result.message,
      });
    }

    return res.status(200).json({
      success: true,
      alreadyProcessed: result.alreadyProcessed,
      credited: result.credited,
      message: result.message,
      amount: result.amount,
      reference: result.reference,
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "paystack.callback.failed",
      category: error.response ? "PROVIDER_REQUEST_FAILED" : "CALLBACK_FAILED",
    }));
    return res.status(error.response ? 502 : 500).json({
      success: false,
      message: "Unable to verify the payment right now. Keep the reference and retry verification.",
    });
  }
};

/**
 * POST /api/paystack/webhook
 * Official Paystack webhook endpoint.
 * 1. Verifies HMAC-SHA512 `x-paystack-signature` against raw request bytes.
 * 2. Routes DVA (`dedicated_nuban`) and `customeridentification.*` events to the existing DVA handler.
 * 3. Confirms checkout `charge.success` (`WALLET_FUNDING`) directly via Paystack Verify API
 *    and credits the customer's wallet atomically with idempotency.
 */
exports.handleWebhook = async (req, res) => {
  const rawBody = getRawBody(req);
  const signature = getPaystackSignature(req);

  if (!rawBody) {
    console.error(JSON.stringify({
      event: "paystack.webhook.rejected",
      status: 401,
      category: "RAW_BODY_UNAVAILABLE",
    }));
    return res.status(401).json({
      success: false,
      message: "Invalid Paystack webhook signature.",
    });
  }

  const sigCheck = paystackAdapter.verifyWebhookSignature(rawBody, signature);
  if (!sigCheck.valid) {
    console.error(JSON.stringify({
      event: "paystack.webhook.rejected",
      status: 401,
      category: sigCheck.reason || "SIGNATURE_MISMATCH",
    }));
    return res.status(401).json({
      success: false,
      message: "Invalid Paystack webhook signature.",
    });
  }

  const payload = req.body && typeof req.body === "object" ? req.body : {};
  const eventType = String(payload.event || "").trim().toLowerCase();
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};

  if (
    eventType === "customeridentification.success" ||
    eventType === "customeridentification.failed"
  ) {
    return handlePaystackDvaWebhook(req, res);
  }

  if (eventType !== "charge.success") {
    return res.status(200).json({
      success: true,
      ignored: true,
      message: "Event acknowledged.",
    });
  }

  if (isDvaPayload(data)) {
    return handlePaystackDvaWebhook(req, res);
  }

  const reference = String(data.reference || "").trim();
  if (!reference) {
    return res.status(400).json({
      success: false,
      message: "Missing transaction reference.",
    });
  }

  try {
    const result = await settlePaystackWalletFunding({
      reference,
      requirePurposeForServerEvent: true,
    });

    if (result.routeToDva) {
      return handlePaystackDvaWebhook(req, res);
    }

    if (!result.ok) {
      if (result.nonSuccess || result.ignored) {
        return res.status(200).json({
          success: true,
          ignored: true,
          credited: false,
          message: result.message,
        });
      }
      return res.status(result.statusCode || 400).json({
        success: false,
        message: result.message,
      });
    }

    console.info(JSON.stringify({
      event: "paystack.webhook.processed",
      reference: result.reference,
      credited: result.credited,
      alreadyProcessed: result.alreadyProcessed,
    }));

    return res.status(200).json({
      success: true,
      credited: result.credited,
      alreadyProcessed: result.alreadyProcessed,
      amount: result.amount,
      reference: result.reference,
      message: result.credited
        ? "Wallet funded successfully."
        : "This wallet funding payment has already been processed.",
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "paystack.webhook.failed",
      reference,
      category: error.response ? "PROVIDER_REQUEST_FAILED" : "WEBHOOK_PROCESSING_FAILED",
    }));
    return res.status(503).json({
      success: false,
      message: "Unable to process Paystack webhook right now.",
    });
  }
};

/**
 * Reconciles one Paystack payment reference directly against Paystack's Verify API.
 * Handles both Dedicated Virtual Account (`dedicated_nuban`) and checkout (`WALLET_FUNDING`) deposits.
 * Never credits unless Paystack's live Verify API explicitly confirms `status === "success"` and `currency === "NGN"`.
 */
const reconcileSinglePaystackReference = async (reference) => {
  const cleanRef = String(reference || "").trim();
  if (!cleanRef) {
    return { reference: "", status: "INVALID_REFERENCE", credited: false };
  }

  const payment = await fetchVerifiedPaystackPayment(cleanRef);
  if (!payment) {
    return { reference: cleanRef, status: "NOT_FOUND_ON_PAYSTACK", credited: false };
  }

  const status = String(payment.status || "").trim().toLowerCase();
  const currency = String(payment.currency || "").trim().toUpperCase();
  if (status !== "success" || currency !== "NGN") {
    return {
      reference: cleanRef,
      status: "NOT_SUCCESSFUL",
      providerStatus: status,
      currency,
      credited: false,
    };
  }

  if (isDvaPayload(payment)) {
    const receiverAccountNumber = String(
      payment.authorization?.receiver_bank_account_number ||
        payment.metadata?.receiver_account_number ||
        ""
    ).trim();
    const amountKobo = Number(payment.amount);
    const amountNgn = Number.isFinite(amountKobo) ? Math.round(amountKobo) / 100 : 0;
    const outcome = await settleVerifiedVirtualAccountDeposit({
      provider: "PAYSTACK",
      eventKey: `reconcile:paystack:${cleanRef}`,
      eventType: "charge.success",
      paymentReference: String(payment.reference || cleanRef).trim(),
      verifiedPayment: {
        verified: true,
        provider: "PAYSTACK",
        reference: String(payment.reference || cleanRef).trim(),
        status,
        currency,
        channel: "dedicated_nuban",
        amount: amountNgn,
        fees: Number.isFinite(Number(payment.fees)) ? Math.round(Number(payment.fees)) / 100 : 0,
        accountNumber: /^\d{10}$/.test(receiverAccountNumber) ? receiverAccountNumber : null,
        customerCode: String(payment.customer?.customer_code || "").trim() || null,
        rawData: payment,
      },
      rawPayload: JSON.stringify({ source: "reconcile_api", reference: cleanRef }),
      signature: "reconcile_api",
      parsedPayload: {
        source: "reconcile_api",
        reference: cleanRef,
        channel: "dedicated_nuban",
        currency,
      },
    });
    return {
      reference: cleanRef,
      channel: "dedicated_nuban",
      amount: amountNgn,
      status: outcome.status,
      credited: outcome.credited,
      transactionId: outcome.transactionId || null,
      reason: outcome.reason || null,
    };
  }

  const result = await settlePaystackWalletFunding({
    reference: cleanRef,
    requirePurposeForServerEvent: true,
  });
  return {
    reference: cleanRef,
    channel: String(payment.channel || "checkout"),
    amount: result.amount || Number(payment.amount) / 100,
    status: result.ok
      ? result.credited
        ? "CREDITED"
        : "ALREADY_PROCESSED"
      : "SKIPPED",
    credited: Boolean(result.credited),
    reason: result.ok ? null : result.message,
  };
};

exports.reconcileSinglePaystackReference = reconcileSinglePaystackReference;

/**
 * POST /api/paystack/reconcile
 * Head Office / Super Admin endpoint to verify and recover previously successful,
 * uncredited Paystack deposits directly against Paystack's Verify API.
 */
exports.reconcileDeposits = async (req, res) => {
  try {
    const role = String(req.user?.role || "").trim().toUpperCase();
    if (!["SUPER_ADMIN", "HEAD_OFFICE", "ADMIN"].includes(role)) {
      return res.status(403).json({
        success: false,
        message: "Only authorized Head Office administrators can reconcile Paystack deposits.",
      });
    }

    let references = Array.isArray(req.body?.references)
      ? req.body.references.map((r) => String(r || "").trim()).filter(Boolean)
      : [];

    if (references.length === 0) {
      const limit = Math.min(Math.max(Number(req.body?.limit) || 25, 1), 50);
      const secretKey = getSecretKey();
      const listResp = await axios.get(`${PAYSTACK_BASE_URL}/transaction`, {
        headers: { Authorization: `Bearer ${secretKey}` },
        params: { status: "success", perPage: limit },
        timeout: 30000,
      });
      const rows = Array.isArray(listResp.data?.data) ? listResp.data.data : [];
      references = rows
        .map((row) => String(row?.reference || "").trim())
        .filter(Boolean);
    }

    const uniqueRefs = [...new Set(references)].slice(0, 50);
    const results = [];
    for (const ref of uniqueRefs) {
      try {
        results.push(await reconcileSinglePaystackReference(ref));
      } catch (error) {
        results.push({
          reference: ref,
          status: "FAILED",
          credited: false,
          reason: error.statusCode === 409 ? "REFERENCE_CONFLICT" : "RECONCILIATION_ERROR",
        });
      }
    }

    return res.status(200).json({
      success: true,
      checked: results.length,
      creditedCount: results.filter((r) => r.credited).length,
      alreadyProcessedCount: results.filter((r) => r.status === "ALREADY_PROCESSED").length,
      results,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "paystack.reconcile.failed",
        category: error.response ? "PROVIDER_REQUEST_FAILED" : "RECONCILE_FAILED",
      })
    );
    return res.status(502).json({
      success: false,
      message: "Unable to reconcile Paystack deposits right now.",
    });
  }
};