const crypto = require("crypto");
const mongoose = require("mongoose");

const User = require("../models/user.model");
const Transaction = require(
  "../models/transaction.model"
);
const SecurewaveWebhook = require(
  "../models/securewaveWebhook.model"
);
const { postCredit } = require("../services/ledger.service");
const Audit = require("../models/adminAuditLog.model");

const getHeaderValue = (req, name) => {
  const value =
    req.headers[String(name).toLowerCase()];

  if (Array.isArray(value)) {
    return String(value[0] || "").trim();
  }

  return String(value || "").trim();
};

const safeCompare = (first, second) => {
  const firstBuffer = Buffer.from(
    String(first || ""),
    "utf8"
  );

  const secondBuffer = Buffer.from(
    String(second || ""),
    "utf8"
  );

  if (
    firstBuffer.length === 0 ||
    firstBuffer.length !== secondBuffer.length
  ) {
    return false;
  }

  return crypto.timingSafeEqual(
    firstBuffer,
    secondBuffer
  );
};

const verifySignature = (req) => {
  const secret = String(
    process.env.SECUREWAVE_WEBHOOK_SECRET || ""
  ).trim();

  if (!secret) {
    const error = new Error(
      "SecureWaveNG webhook secret is not configured."
    );

    error.statusCode = 503;
    throw error;
  }

  const receivedSignature =
    getHeaderValue(req, "x-signature") ||
    getHeaderValue(
      req,
      "x-securewave-signature"
    ) ||
    getHeaderValue(
      req,
      "securewave-signature"
    );

  if (!receivedSignature) {
    return false;
  }

  if (!Buffer.isBuffer(req.rawBody)) {
    return false;
  }

  const normalizedSignature =
    receivedSignature
      .replace(/^sha256=/i, "")
      .trim();

  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(req.rawBody)
    .digest("hex");

  const expectedBase64 = crypto
    .createHmac("sha256", secret)
    .update(req.rawBody)
    .digest("base64");

  return (
    safeCompare(
      normalizedSignature,
      expectedHex
    ) ||
    safeCompare(
      normalizedSignature,
      expectedBase64
    )
  );
};

// Receiver/sender routing is explicit and independently contract-tested.
const { extractWebhookData } = require("../services/securewaveDepositPayload.service");

const isSuccessfulPayment = (data) => {
  const acceptedStatuses = [
    "payment_successful",
    "payment successful",
    "successful",
    "success",
    "completed",
    "complete",
    "approved",
    "paid",
  ];

  return (
    // A generic "paid" event must not override an explicit failed/pending
    // transaction status in the same authenticated provider notification.
    acceptedStatuses.includes(data.transactionStatus || data.notificationStatus) &&
    (!data.transactionType || ["transfer", "bank_transfer", "deposit", "virtual_account"].includes(data.transactionType))
  );
};

const findCustomer = async (data) => {
  // Bank account/provider identity is authoritative. Sender contact details
  // must never route money to a different wallet when the account is unknown.
  const identity = { role: "CUSTOMER", status: "ACTIVE", isDeleted: { $ne: true },
    deletedAt: null, "virtualAccount.provider": "SECUREWAVENG" };

  if (data.accountNumber) {
    identity["virtualAccount.accountNumber"] = data.accountNumber;
  }

  if (data.providerCustomerId) {
    identity["virtualAccount.providerCustomerId"] = data.providerCustomerId;
  }

  if (!data.accountNumber) return null;
  // Do not choose an arbitrary owner if legacy account associations conflict.
  const matches = await User.find(identity).limit(2);
  return matches.length === 1 ? matches[0] : null;
};

const markFailed = async (
  webhookId,
  reason
) => {
  if (!webhookId) {
    return;
  }

  await SecurewaveWebhook.updateOne(
    {
      _id: webhookId,
      status: {
        $ne: "PROCESSED",
      },
    },
    {
      $set: {
        status: "FAILED",
        failureReason: reason,
        processedAt: new Date(),
      },
    }
  );
};

exports.handleVirtualAccountWebhook =
  async (req, res) => {

    console.log("SecureWave webhook received.");

    let webhookEvent = null;
    let session = null;

    try {
      if (!verifySignature(req)) {
        console.warn(JSON.stringify({
          event: "securewave.deposit.rejected", category: "SIGNATURE_INVALID_OR_MISSING",
          rawBodyPresent: Buffer.isBuffer(req.rawBody),
        }));
        return res.status(401).json({
          success: false,
          message:
            "Invalid SecureWaveNG webhook signature.",
        });
      }

      // Process exactly the authenticated bytes, not a middleware-mutated body.
      const payload = JSON.parse(req.rawBody.toString("utf8"));
      const data =
        extractWebhookData(payload);

      if (!data.transactionId) {
        return res.status(400).json({
          success: false,
          message:
            "Webhook transaction ID is missing.",
        });
      }

      // A concurrent delivery must never reset a committed event to PROCESSING.
      const receipt = {
        rawPayload: req.rawBody.toString("utf8"),
        signature: getHeaderValue(req, "x-signature") ||
          getHeaderValue(req, "x-securewave-signature") ||
          getHeaderValue(req, "securewave-signature"),
        digest: crypto.createHash("sha256").update(req.rawBody).digest("hex"),
        verifiedAt: new Date(),
      };
      try {
        webhookEvent = await SecurewaveWebhook.findOneAndUpdate(
          { transactionId: data.transactionId },
          { $setOnInsert: {
            transactionId: data.transactionId, providerReference: data.providerReference || null,
            accountNumber: data.accountNumber || null,
            notificationStatus: data.notificationStatus || null,
            transactionStatus: data.transactionStatus || null,
            transactionType: data.transactionType || null,
            amount: data.amount, fees: data.fees, settlementAmount: data.settlementAmount,
            currency: data.currency, status: "RECEIVED", payload, receipt,
          } },
          { upsert: true, returnDocument: "after" }
        );
      } catch (error) {
        if (error.code !== 11000) throw error;
        webhookEvent = await SecurewaveWebhook.findOne({ transactionId: data.transactionId });
        if (!webhookEvent) throw error;
      }
      await SecurewaveWebhook.updateOne(
        { _id: webhookEvent._id, status: { $ne: "PROCESSED" } },
        { $set: { receipt } }
      );

      if (!isSuccessfulPayment(data)) {
        await SecurewaveWebhook.updateOne(
          { _id: webhookEvent._id, status: { $in: ["RECEIVED", "IGNORED"] } },
          { $set: { status: "IGNORED", failureReason: "Notification is not a confirmed successful deposit.",
            processedAt: new Date() } }
        );

        return res.status(200).json({
          success: true,
          message:
            "Webhook received but no wallet credit was required.",
        });
      }

      if (data.currency !== "NGN") {
        await markFailed(
          webhookEvent._id,
          `Unsupported currency: ${data.currency}`
        );

        return res.status(400).json({
          success: false,
          message:
            "Webhook currency is not supported.",
        });
      }

      if (data.amount <= 0) {
        await markFailed(
          webhookEvent._id,
          "Webhook amount is invalid."
        );

        return res.status(400).json({
          success: false,
          message:
            "Webhook amount is invalid.",
        });
      }

      const customer =
        await findCustomer(data);

      if (!customer) {
        console.error(
          "SecureWave webhook customer match unavailable."
        );

        await markFailed(
          webhookEvent._id,
          "No ServicePay customer matches the webhook customer details."
        );

        return res.status(404).json({
          success: false,
          message:
            "Virtual account customer was not found.",
        });
      }

      session =
        await mongoose.startSession();

      await session.withTransaction(
        async () => {
          const duplicateCandidates = await Transaction.find({
            $or: [
              { reference: data.transactionId },
              ...(data.providerReference ? [
                { provider: "SECUREWAVENG", serviceType: "WALLET_FUNDING", providerReference: data.providerReference },
                { provider: "SECUREWAVENG", serviceType: "WALLET_FUNDING",
                  "providerResponse.provider_reference": data.providerReference },
              ] : []),
            ],
          }).limit(2).session(session);
          if (duplicateCandidates.length > 1) {
            throw Object.assign(new Error("Conflicting funding identities require investigation."), { statusCode: 409 });
          }
          const duplicateTransaction = duplicateCandidates[0];

          if (duplicateTransaction) {
            if (String(duplicateTransaction.customerId) !== String(customer._id) ||
                duplicateTransaction.serviceType !== "WALLET_FUNDING" ||
                duplicateTransaction.provider !== "SECUREWAVENG" ||
                duplicateTransaction.status !== "SUCCESSFUL" ||
                Number(duplicateTransaction.amount) !== data.amount ||
                (duplicateTransaction.providerReference && data.providerReference &&
                  duplicateTransaction.providerReference !== data.providerReference)) {
              throw Object.assign(new Error("Funding reference conflicts with an existing transaction."), {
                statusCode: 409,
              });
            }
            await SecurewaveWebhook.updateOne(
              {
                _id:
                  webhookEvent._id,
              },
              {
                $set: {
                  status:
                    "PROCESSED",

                  creditedUserId:
                    duplicateTransaction
                      .customerId,

                  walletCreditedAmount:
                    duplicateTransaction
                      .amount,

                  failureReason:
                    null,

                  processedAt:
                    new Date(),
                },
              },
              {
                session,
              }
            );

            return;
          }

          const updatedCustomer =
            await User.findOneAndUpdate(
              {
                _id: customer._id,
                role: "CUSTOMER",
                status: "ACTIVE",
                isDeleted: { $ne: true }, deletedAt: null,
                "virtualAccount.provider": "SECUREWAVENG",
                "virtualAccount.accountNumber": data.accountNumber,
                ...(data.providerCustomerId ? {
                  "virtualAccount.providerCustomerId": data.providerCustomerId,
                } : {}),
              },
              {
                $inc: {
                  walletBalance:
                    data.amount,

                  totalTransactions:
                    1,
                },

              },
              {
                returnDocument: "after",
                session,
              }
            );

          if (!updatedCustomer) {
            throw new Error(
              "Customer is not active or could not be updated."
            );
          }

          const [fundingTransaction] = await Transaction.create(
            [
              {
                reference:
                  data.transactionId,

                customerId:
                  updatedCustomer._id,

                agentId:
                  updatedCustomer.agentId ||
                  null,

                stateManagerId:
                  updatedCustomer
                    .stateManagerId ||
                  null,

                zonalManagerId:
                  updatedCustomer
                    .zonalManagerId ||
                  null,

                serviceType:
                  "WALLET_FUNDING",

                provider:
                  "SECUREWAVENG",

                phone:
                  updatedCustomer.phone,

                amount:
                  data.amount,

                status:
                  "SUCCESSFUL",

                providerResponse:
                  payload,
                providerReference: data.providerReference || data.transactionId,
              },
            ],
            {
              session,
            }
          );

          // The same transaction commits the wallet, financial record and
          // immutable ledger evidence. Existing credit-alert delivery discovers
          // this entry only after commit; no audio is sent from a webhook.
          const ledgerResult = await postCredit({
            userId: updatedCustomer._id,
            amount: data.amount,
            openingBalance: updatedCustomer.walletBalance - data.amount,
            closingBalance: updatedCustomer.walletBalance,
            service: "WALLET_FUNDING",
            reference: data.transactionId,
            idempotencyKey: data.providerReference
              ? `securewave:bank-funding:${crypto.createHash("sha256").update(data.providerReference).digest("hex")}`
              : `securewave:funding:${data.transactionId}`,
            transactionId: fundingTransaction._id,
            narration: "Verified SecureWaveNG virtual account deposit",
            metadata: { walletType: "MAIN", provider: "SECUREWAVENG" },
            session,
          });
          if (ledgerResult.duplicate) {
            throw Object.assign(new Error("Funding ledger identity already exists without its transaction."), {
              statusCode: 409,
            });
          }
          if (req.fundingReconciliationActor) {
            await Audit.create([{
              actorId: req.fundingReconciliationActor.id,
              actorRole: "HEAD_OFFICE", action: "FINTECH_OPERATION",
              targetUserId: updatedCustomer._id,
              reason: req.fundingReconciliationActor.reason,
              metadata: {
                operation: "SECUREWAVE_AUTHENTICATED_DEPOSIT_RECOVERY",
                webhookId: webhookEvent._id, transactionId: fundingTransaction._id,
                receiptDigest: receipt.digest, amount: data.amount,
              },
            }], { session });
          }

          await SecurewaveWebhook.updateOne(
            {
              _id:
                webhookEvent._id,
            },
            {
              $set: {
                status:
                  "PROCESSED",

                creditedUserId:
                  updatedCustomer._id,

                walletCreditedAmount:
                  data.amount,

                  providerReference: data.providerReference || null,
                  accountNumber: data.accountNumber || null,
                  notificationStatus: data.notificationStatus || null,
                  transactionStatus: data.transactionStatus || null,
                  transactionType: data.transactionType || null,
                  amount: data.amount, fees: data.fees, settlementAmount: data.settlementAmount,
                  currency: data.currency, payload, receipt,

                failureReason:
                  null,

                processedAt:
                  new Date(),
              },
            },
            {
              session,
            }
          );
        }
      );

      console.log(
        "SecureWave webhook credit processed."
      );

      return res.status(200).json({
        success: true,
        message:
          "Wallet funded successfully.",
      });
    } catch (error) {
      console.error(
        "SecureWave webhook processing unavailable.",
        JSON.stringify({
          event: "securewave.deposit.processing_failed",
          category: error.statusCode === 409 ? "REFERENCE_CONFLICT" :
            error.statusCode === 400 ? "INVALID_PAYLOAD" :
              /secret is not configured/.test(error.message || "") ? "WEBHOOK_NOT_CONFIGURED" :
                error.code === 11000 ? "DUPLICATE_RACE" : "PERSISTENCE_OR_PROCESSING_FAILURE",
          status: error.statusCode || 500,
        })
      );

      if (webhookEvent?._id) {
        try {
          await markFailed(
            webhookEvent._id,
            error.statusCode === 409 ? "Funding reference conflicts with financial records." :
              "Deposit processing failed. Inspect sanitized server diagnostics before retrying."
          );
        } catch (updateError) {
          console.error(
            "Unable to record SecureWave webhook failure."
          );
        }
      }

      return res
        .status(
          error.statusCode ||
            error.status ||
            500
        )
        .json({
          success: false,
          message:
            error.statusCode === 400 ? error.message :
              error.statusCode === 503 ? "SecureWaveNG webhook configuration is unavailable." :
                "Unable to process SecureWaveNG webhook.",
        });
    } finally {
      if (session) {
        await session.endSession();
      }
    }
  };
