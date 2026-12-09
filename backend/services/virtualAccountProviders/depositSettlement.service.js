"use strict";

const crypto = require("node:crypto");
const mongoose = require("mongoose");
const User = require("../../models/user.model");
const Transaction = require("../../models/transaction.model");
const VirtualAccountWebhookEvent = require("../../models/virtualAccountWebhookEvent.model");
const { postCredit } = require("../ledger.service");

function normalizeAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100) / 100;
}

function isAtlasCollectionLimitError(error) {
  const msg = String(error?.message || "");
  return /cannot create a new collection|too many namespaces|collection limit|maximum number of collections/i.test(
    msg
  );
}

function buildIdempotencyKey(provider, paymentReference) {
  const hash = crypto
    .createHash("sha256")
    .update(`${String(provider).toUpperCase()}:${String(paymentReference).trim()}`)
    .digest("hex");
  return `va-funding:${String(provider).toLowerCase()}:${hash}`;
}

function buildTransactionReference(provider, paymentReference) {
  return `${String(provider).toUpperCase()}_${String(paymentReference).trim()}`;
}

async function resolveUniqueCustomer({ provider, accountNumber, providerAccountId }) {
  const providerId = String(provider || "").trim().toUpperCase();
  const primaryFilters = [];
  const secondaryFilters = [];

  if (accountNumber && /^\d{10}$/.test(String(accountNumber).trim())) {
    const cleanNum = String(accountNumber).trim();
    primaryFilters.push({
      "virtualAccount.provider": providerId,
      "virtualAccount.accountNumber": cleanNum,
    });
    if (providerId === "PAYSTACK") {
      secondaryFilters.push({
        "virtualAccountsByProvider.PAYSTACK.accountNumber": cleanNum,
      });
    }
  }
  if (providerAccountId && String(providerAccountId).trim()) {
    const cleanId = String(providerAccountId).trim();
    primaryFilters.push({
      "virtualAccount.provider": providerId,
      "virtualAccount.providerAccountId": cleanId,
    });
    if (providerId === "PAYSTACK") {
      secondaryFilters.push({
        "virtualAccountsByProvider.PAYSTACK.providerAccountId": cleanId,
      });
    }
  }
  const orFilters = [...primaryFilters, ...secondaryFilters];
  if (!orFilters.length) {
    return { customer: null, reason: "MISSING_ACCOUNT_IDENTIFIER" };
  }

  const matches = await User.find({
    role: "CUSTOMER",
    status: "ACTIVE",
    isDeleted: { $ne: true },
    deletedAt: null,
    $or: orFilters,
  })
    .select(
      "_id fullName phone email walletBalance agentId stateManagerId zonalManagerId virtualAccount virtualAccountsByProvider"
    )
    .limit(2);

  if (matches.length === 0) {
    return { customer: null, reason: "CUSTOMER_VIRTUAL_ACCOUNT_NOT_FOUND" };
  }
  if (matches.length > 1) {
    return { customer: null, reason: "AMBIGUOUS_VIRTUAL_ACCOUNT_MATCH" };
  }
  return { customer: matches[0], reason: null };
}

/**
 * Atomically settles a provider-verified virtual account deposit into a customer's wallet.
 * Never credits unless `verifiedPayment.verified === true` from a live provider verification API.
 */
async function settleVerifiedVirtualAccountDeposit({
  provider,
  eventKey,
  eventType,
  paymentReference,
  verifiedPayment,
  rawPayload,
  signature,
  parsedPayload,
}) {
  const providerId = String(provider || "").trim().toUpperCase();
  const key = String(eventKey || "").trim();
  const ref = String(paymentReference || "").trim();

  if (!["FINCRA", "PAYSTACK"].includes(providerId)) {
    throw Object.assign(new Error("Unsupported deposit provider."), { statusCode: 400 });
  }
  if (!key || !ref) {
    throw Object.assign(new Error("Event key and payment reference are required."), {
      statusCode: 400,
    });
  }

  // Idempotency gate 1: check existing event by (provider, eventKey) or (provider, paymentReference)
  const existingEvent = await VirtualAccountWebhookEvent.findOne({
    provider: providerId,
    $or: [{ eventKey: key }, { paymentReference: ref }],
  });

  if (existingEvent) {
    if (existingEvent.status === "PROCESSED") {
      return {
        status: "ALREADY_PROCESSED",
        credited: false,
        eventId: String(existingEvent._id),
        transactionId: existingEvent.transactionId ? String(existingEvent.transactionId) : null,
      };
    }
    if (existingEvent.status === "PROCESSING") {
      return {
        status: "IN_PROGRESS",
        credited: false,
        eventId: String(existingEvent._id),
      };
    }
  }

  const rawString = Buffer.isBuffer(rawPayload)
    ? rawPayload.toString("utf8")
    : String(rawPayload || "");
  const receipt = {
    rawPayload: rawString,
    signature: String(signature || ""),
    digest: crypto.createHash("sha256").update(rawString).digest("hex"),
    verifiedAt: new Date(),
  };

  let webhookEvent = existingEvent;
  let webhookEventLogSkipped = false;
  if (!webhookEvent) {
    try {
      webhookEvent = await VirtualAccountWebhookEvent.create({
        provider: providerId,
        eventKey: key,
        paymentReference: ref,
        eventType: eventType || null,
        accountNumber: verifiedPayment?.accountNumber || null,
        providerAccountId: verifiedPayment?.virtualAccountId || null,
        amount: normalizeAmount(verifiedPayment?.amount),
        fees: normalizeAmount(verifiedPayment?.fees),
        currency: String(verifiedPayment?.currency || "NGN").toUpperCase(),
        status: "PROCESSING",
        verificationStatus: verifiedPayment?.verified ? "VERIFIED" : "FAILED",
        verifiedAt: verifiedPayment?.verified ? new Date() : null,
        payload: parsedPayload || {},
        receipt,
      });
    } catch (error) {
      if (error.code === 11000) {
        return { status: "ALREADY_PROCESSED", credited: false };
      }
      if (isAtlasCollectionLimitError(error)) {
        webhookEventLogSkipped = true;
        console.error(
          JSON.stringify({
            event: "virtual_account.webhook_event_log_skipped",
            provider: providerId,
            category: "DB_COLLECTION_LIMIT",
            reference: ref,
          })
        );
      } else {
        throw error;
      }
    }
  } else {
    const claimed = await VirtualAccountWebhookEvent.findOneAndUpdate(
      { _id: webhookEvent._id, status: { $in: ["RECEIVED", "FAILED"] } },
      { $set: { status: "PROCESSING", failureReason: null } },
      { returnDocument: "after" }
    );
    if (!claimed) {
      return { status: "ALREADY_PROCESSED", credited: false };
    }
    webhookEvent = claimed;
  }

  const safeUpdateWebhookEvent = async (update, opts) => {
    if (!webhookEvent?._id) return;
    await VirtualAccountWebhookEvent.updateOne({ _id: webhookEvent._id }, update, opts);
  };

  // Strict rule: never credit a wallet unless provider verification API explicitly confirmed it.
  if (!verifiedPayment || verifiedPayment.verified !== true) {
    await safeUpdateWebhookEvent({
      $set: {
        status: "FAILED",
        verificationStatus: "FAILED",
        failureReason: "PROVIDER_VERIFICATION_NOT_CONFIRMED",
      },
    });
    return {
      status: "VERIFICATION_FAILED",
      credited: false,
      eventId: webhookEvent?._id ? String(webhookEvent._id) : null,
    };
  }

  const amount = normalizeAmount(verifiedPayment.amount);
  if (amount <= 0 || String(verifiedPayment.currency || "").toUpperCase() !== "NGN") {
    await safeUpdateWebhookEvent({
      $set: {
        status: "FAILED",
        verificationStatus: "MISMATCH",
        failureReason: "INVALID_VERIFIED_AMOUNT_OR_CURRENCY",
      },
    });
    return {
      status: "INVALID_PAYMENT",
      credited: false,
      eventId: webhookEvent?._id ? String(webhookEvent._id) : null,
    };
  }

  const { customer, reason } = await resolveUniqueCustomer({
    provider: providerId,
    accountNumber: verifiedPayment.accountNumber,
    providerAccountId: verifiedPayment.virtualAccountId,
  });

  if (!customer) {
    await safeUpdateWebhookEvent({
      $set: {
        status: "FAILED",
        verificationStatus: "VERIFIED",
        failureReason: reason,
      },
    });
    return {
      status: "CUSTOMER_NOT_RESOLVED",
      credited: false,
      reason,
      eventId: webhookEvent?._id ? String(webhookEvent._id) : null,
    };
  }

  const txReference = buildTransactionReference(providerId, ref);
  const idempotencyKey = buildIdempotencyKey(providerId, ref);

  const session = await mongoose.startSession();
  let settledTransactionId = null;
  let newWalletBalance = null;
  let duplicateDetected = false;

  try {
    await session.withTransaction(async () => {
      // Idempotency gate 2: check existing Transaction inside the transaction
      const existingTx = await Transaction.findOne({
        $or: [
          { reference: txReference },
          { provider: providerId, providerReference: ref },
        ],
      }).session(session);

      if (existingTx) {
        if (
          existingTx.serviceType !== "WALLET_FUNDING" ||
          String(existingTx.customerId) !== String(customer._id) ||
          Math.abs(Number(existingTx.amount) - amount) > 0.005
        ) {
          throw Object.assign(
            new Error("Payment reference conflicts with an existing transaction."),
            { statusCode: 409 }
          );
        }
        duplicateDetected = true;
        settledTransactionId = String(existingTx._id);
        await safeUpdateWebhookEvent(
          {
            $set: {
              status: "PROCESSED",
              creditedUserId: existingTx.customerId,
              walletCreditedAmount: existingTx.amount,
              transactionId: existingTx._id,
              processedAt: new Date(),
            },
          },
          { session }
        );
        return;
      }

      const updatedCustomer = await User.findOneAndUpdate(
        {
          _id: customer._id,
          status: "ACTIVE",
          isDeleted: { $ne: true },
          deletedAt: null,
        },
        {
          $inc: {
            walletBalance: amount,
            totalTransactions: 1,
          },
        },
        { returnDocument: "after", session }
      );

      if (!updatedCustomer) {
        throw Object.assign(new Error("Customer is not active or could not be credited."), {
          statusCode: 409,
        });
      }

      const [fundingTx] = await Transaction.create(
        [
          {
            reference: txReference,
            customerId: updatedCustomer._id,
            agentId: updatedCustomer.agentId || null,
            stateManagerId: updatedCustomer.stateManagerId || null,
            zonalManagerId: updatedCustomer.zonalManagerId || null,
            serviceType: "WALLET_FUNDING",
            provider: providerId,
            phone: updatedCustomer.phone,
            amount,
            status: "SUCCESSFUL",
            providerReference: ref,
            providerStatus: "SUCCESSFUL",
            idempotencyKey,
            providerResponse: {
              verifiedStatus: verifiedPayment.status,
              currency: verifiedPayment.currency,
              accountNumber: verifiedPayment.accountNumber || null,
              webhookVerification: {
                verified: true,
                provider: providerId,
                webhookEventId: webhookEvent?._id ? String(webhookEvent._id) : null,
                webhookEventLogSkipped,
                verifiedAt: new Date().toISOString(),
              },
            },
          },
        ],
        { session }
      );

      const openingBalance = updatedCustomer.walletBalance - amount;
      const closingBalance = updatedCustomer.walletBalance;

      const ledgerResult = await postCredit({
        userId: updatedCustomer._id,
        amount,
        openingBalance,
        closingBalance,
        service: "WALLET_FUNDING",
        reference: txReference,
        idempotencyKey,
        transactionId: fundingTx._id,
        narration: `Verified ${providerId} virtual account deposit`,
        metadata: { walletType: "MAIN", provider: providerId },
        session,
      });

      if (ledgerResult.duplicate) {
        throw Object.assign(
          new Error("Funding ledger entry already exists for this payment reference."),
          { statusCode: 409 }
        );
      }

      await safeUpdateWebhookEvent(
        {
          $set: {
            status: "PROCESSED",
            verificationStatus: "VERIFIED",
            verifiedAt: new Date(),
            creditedUserId: updatedCustomer._id,
            walletCreditedAmount: amount,
            transactionId: fundingTx._id,
            accountNumber:
              verifiedPayment.accountNumber || updatedCustomer.virtualAccount?.accountNumber || null,
            providerAccountId:
              verifiedPayment.virtualAccountId ||
              updatedCustomer.virtualAccount?.providerAccountId ||
              null,
            amount,
            fees: normalizeAmount(verifiedPayment.fees),
            currency: "NGN",
            failureReason: null,
            processedAt: new Date(),
          },
        },
        { session }
      );

      settledTransactionId = String(fundingTx._id);
      newWalletBalance = closingBalance;
    });
  } catch (error) {
    if (error.code === 11000) {
      const existingTx = await Transaction.findOne({
        $or: [
          { reference: txReference },
          { provider: providerId, providerReference: ref },
        ],
      });
      if (
        existingTx &&
        existingTx.serviceType === "WALLET_FUNDING" &&
        String(existingTx.customerId) === String(customer._id) &&
        Math.abs(Number(existingTx.amount) - amount) <= 0.005
      ) {
        await safeUpdateWebhookEvent({
          $set: {
            status: "PROCESSED",
            creditedUserId: existingTx.customerId,
            walletCreditedAmount: existingTx.amount,
            transactionId: existingTx._id,
            processedAt: new Date(),
          },
        }).catch(() => {});
        return {
          status: "ALREADY_PROCESSED",
          credited: false,
          amount: existingTx.amount,
          transactionId: String(existingTx._id),
          eventId: webhookEvent?._id ? String(webhookEvent._id) : null,
        };
      }
    }
    await safeUpdateWebhookEvent({
      $set: {
        status: "FAILED",
        failureReason:
          error.statusCode === 409
            ? "REFERENCE_CONFLICT"
            : error.code === 11000
              ? "DUPLICATE_RACE"
              : "SETTLEMENT_FAILED",
      },
    }).catch(() => {});
    throw error;
  } finally {
    await session.endSession();
  }

  return {
    status: duplicateDetected ? "ALREADY_PROCESSED" : "CREDITED",
    credited: !duplicateDetected,
    amount,
    walletBalance: newWalletBalance,
    transactionId: settledTransactionId,
    eventId: webhookEvent?._id ? String(webhookEvent._id) : null,
  };
}

module.exports = {
  buildIdempotencyKey,
  buildTransactionReference,
  resolveUniqueCustomer,
  settleVerifiedVirtualAccountDeposit,
};
