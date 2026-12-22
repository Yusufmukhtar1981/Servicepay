const User = require("../models/user.model");
const { randomUUID } = require("node:crypto");

const VIRTUAL_ACCOUNT_UNAVAILABLE =
  "Virtual account service is temporarily unavailable. Please try again later.";
const safeProvisioningFailure = (message) =>
  /^(PROVIDER_ACCESS_REJECTED|CONFIGURATION_UNAVAILABLE)$/.test(String(message || "")) ||
  /this ip address .{0,60}not whitelisted/i.test(String(message || "")) ||
  /^SecureWaveNG (live API keys|Business ID|merchant BVN).*(not configured|exactly 11 digits)/.test(String(message || ""));
const sanitizeProviderMessage = (message) => {
  const raw = String(message || "").trim();
  if (!raw) return "";
  return raw
    .replace(/sk_(?:live|test)_[A-Za-z0-9]+/gi, "[REDACTED_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\b\d{10,11}\b/g, "[REDACTED_NUM]")
    .slice(0, 220);
};
const logProviderFailure = (event, error, attemptId, providerOverride) => {
  const message = String(error?.message || "");
  const provider = String(error?.provider || providerOverride || "SECUREWAVENG").toUpperCase();
  const ip = /this ip address (\d{1,3}(?:\.\d{1,3}){3}) is not whitelisted/i.exec(message)?.[1];
  const sanitized = sanitizeProviderMessage(message);
  console.error(JSON.stringify({
    event,
    provider,
    status: Number.isInteger(error?.statusCode) ? error.statusCode : 500,
    ...(error?.code ? { code: String(error.code) } : {}),
    ...(error?.endpoint ? { endpoint: String(error.endpoint).split("?")[0] } : {}),
    category: ip ? "IP_NOT_WHITELISTED" : (error?.code || "PROVIDER_UNAVAILABLE"),
    ...(sanitized && provider !== "SECUREWAVENG" ? { providerMessage: sanitized } : {}),
    ...(ip ? { outboundIp: ip } : {}),
    ...(attemptId ? { attemptId } : {}),
  }));
};
const mapPaystackCustomerError = (error) => {
  const code = String(error?.code || "");
  const statusCode = Number(error?.statusCode) || 503;
  const raw = String(error?.message || "");

  if (code === "PAYSTACK_VALIDATION_SUBMITTED" || statusCode === 202) {
    return {
      status: 202,
      message:
        "Identity verification was submitted to Paystack. Please wait a moment and check your account status.",
    };
  }
  if (code === "PAYSTACK_VALIDATION_REQUIRED") {
    return {
      status: 400,
      message:
        "Paystack requires customer identity verification before issuing a dedicated virtual account.",
    };
  }
  if (code === "COMPLIANCE_REQUIREMENT_UNMET") {
    return {
      status: statusCode >= 400 && statusCode < 500 ? statusCode : 400,
      message: raw || "Additional verification or consent is required for Paystack virtual accounts.",
    };
  }
  if (code === "PAYSTACK_API_ERROR" && (statusCode === 400 || statusCode === 422)) {
    if (/phone/i.test(raw)) {
      return {
        status: 400,
        message: "Please update your profile phone number to a valid Nigerian phone number before creating a Paystack virtual account.",
      };
    }
    if (/email/i.test(raw)) {
      return {
        status: 400,
        message: "Please update your profile email address before creating a Paystack virtual account.",
      };
    }
    if (/first.?name|last.?name|name/i.test(raw)) {
      return {
        status: 400,
        message: "Please ensure your full name (first and last name) is set on your profile before creating a Paystack virtual account.",
      };
    }
    if (/bank|provider|slug/i.test(raw)) {
      return {
        status: 503,
        message: "The selected Paystack partner bank is currently unavailable. Please try again shortly or use SecureWaveNG.",
      };
    }
    return {
      status: 400,
      message: sanitizeProviderMessage(raw) || "Unable to create Paystack virtual account with your current profile details.",
    };
  }
  return {
    status: 503,
    message:
      "Paystack virtual account service is temporarily unavailable. Please try again shortly or use SecureWaveNG.",
  };
};

const {
  getBanks,
  validateAccountName,
  generateVirtualAccount,
} = require("../services/securewave.service");
const {
  generateVirtualAccountWithFallback,
  getCustomerAvailableFundingProviders,
  getAdapter,
} = require("../services/virtualAccountProviders");

const getAuthenticatedUserId = (req) => {
  return (
    req.user?._id ||
    req.user?.id ||
    req.user?.userId ||
    null
  );
};

const formatVirtualAccount = (virtualAccount) => {
  if (!virtualAccount) {
    return {
      provider: null,
      accountNumber: null,
      accountName: null,
      bankName: null,
      bankCode: null,
      status: "NOT_CREATED",
      failureReason: null,
      createdAt: null,
      updatedAt: null,
    };
  }

  return {
    provider: virtualAccount.provider || null,
    accountNumber:
      virtualAccount.accountNumber || null,
    accountName:
      virtualAccount.accountName || null,
    bankName:
      virtualAccount.bankName || null,
    bankCode:
      virtualAccount.bankCode || null,
    accountReference:
      virtualAccount.accountReference ||
      virtualAccount.customerReference ||
      null,
    status:
      virtualAccount.status || "NOT_CREATED",
    failureReason:
      virtualAccount.failureReason ? VIRTUAL_ACCOUNT_UNAVAILABLE : null,
    createdAt:
      virtualAccount.createdAt || null,
    updatedAt:
      virtualAccount.updatedAt || null,
  };
};

const extractVirtualAccount = (providerResponse) => {
  const responseData = providerResponse?.data;

  let account = null;

  if (Array.isArray(responseData)) {
    account = responseData[0] || null;
  } else if (
    responseData &&
    typeof responseData === "object"
  ) {
    if (Array.isArray(responseData.accounts)) {
      account = responseData.accounts[0] || null;
    } else if (
      responseData.virtual_account &&
      typeof responseData.virtual_account === "object"
    ) {
      account = responseData.virtual_account;
    } else if (
      responseData.virtualAccount &&
      typeof responseData.virtualAccount === "object"
    ) {
      account = responseData.virtualAccount;
    } else {
      account = responseData;
    }
  }

  if (!account) {
    return null;
  }

  const accountNumber = String(
    account.account_number ||
      account.accountNumber ||
      account.number ||
      ""
  ).trim();

  const accountName = String(
    account.account_name ||
      account.accountName ||
      account.name ||
      ""
  ).trim();

  const bankName = String(
    account.account_bank ||
      account.bank_name ||
      account.bankName ||
      account.bank ||
      ""
  ).trim();

  const bankCode = String(
    account.bank_code ||
      account.bankCode ||
      ""
  ).trim();

  const customerReference = String(
    account.customer_reference ||
      account.customerReference ||
      account.reference ||
      account.provider_reference ||
      account.providerReference ||
      ""
  ).trim();

  const providerCustomerId = String(
    account.customer_id ||
      account.customerId ||
      account.id ||
      ""
  ).trim();

  if (!/^\d{10}$/.test(accountNumber) || !accountName || !bankName) {
    return null;
  }

  return {
    accountNumber,
    accountName,
    bankName,
    bankCode,
    customerReference,
    providerCustomerId,
  };
};

/*
 * GET /api/securewave/banks
 */
exports.getBanks = async (req, res) => {
  try {
    const response = await getBanks();
    if (response?.success === false || response?.status === false ||
        ["failed", "error"].includes(String(response?.status || "").toLowerCase())) {
      throw new Error("Provider bank request rejected.");
    }

    return res.status(200).json({
      success: true,
      ...response,
    });
  } catch (error) {
    logProviderFailure("securewave.banks.failed", error);

    return res
      .status(503)
      .json({
        success: false,
        message: "Bank service is temporarily unavailable. Please try again later.",
      });
  }
};

/*
 * GET /api/securewave/virtual-account
 */
exports.getMyVirtualAccount = async (req, res) => {
  try {
    const authenticatedUserId =
      getAuthenticatedUserId(req);

    if (!authenticatedUserId) {
      return res.status(401).json({
        success: false,
        message: "Authentication is required.",
      });
    }

    const customer = await User.findById(
      authenticatedUserId
    ).select(
      "fullName email phone role status virtualAccount virtualAccountConsent virtualAccountsByProvider"
    );

    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found.",
      });
    }

    if (customer.role !== "CUSTOMER") {
      return res.status(403).json({
        success: false,
        message:
          "Virtual accounts are currently available to customers only.",
      });
    }

    const virtualAccount =
      formatVirtualAccount(
        customer.virtualAccount
      );

    const hasActiveAccount =
      virtualAccount.status === "ACTIVE" &&
      Boolean(virtualAccount.accountNumber);

    const availableProviders = await getCustomerAvailableFundingProviders();

    const primaryProvider = String(
      customer.virtualAccount?.provider || ""
    )
      .trim()
      .toUpperCase();
    const securewaveSource =
      customer.virtualAccountsByProvider?.SECUREWAVENG?.accountNumber ||
      customer.virtualAccountsByProvider?.SECUREWAVENG?.status
        ? customer.virtualAccountsByProvider.SECUREWAVENG
        : !primaryProvider || primaryProvider === "SECUREWAVENG"
          ? customer.virtualAccount
          : null;
    const securewaveAccount = formatVirtualAccount(securewaveSource);
    const paystackSource =
      customer.virtualAccountsByProvider?.PAYSTACK?.accountNumber ||
      customer.virtualAccountsByProvider?.PAYSTACK?.status
        ? customer.virtualAccountsByProvider.PAYSTACK
        : primaryProvider === "PAYSTACK"
          ? customer.virtualAccount
          : null;
    const paystackAccount = formatVirtualAccount(paystackSource);

    const consentRecorded = Boolean(
      customer.virtualAccount?.consentRecordedAt ||
      customer.virtualAccountConsent?.acceptedAt ||
      customer.virtualAccountConsent?.accepted === true
    );

    // Non-blocking background auto-provisioning for any eligible, currently available missing account
    const availableProviderIds = new Set(
      (Array.isArray(availableProviders) ? availableProviders : []).map((p) =>
        String(p?.provider || "").trim().toUpperCase()
      )
    );
    const missingProviders = [];
    if (
      consentRecorded &&
      availableProviderIds.has("PAYSTACK") &&
      paystackAccount.status === "NOT_CREATED" &&
      !paystackAccount.accountNumber
    ) {
      missingProviders.push("PAYSTACK");
    }
    if (
      availableProviderIds.has("SECUREWAVENG") &&
      securewaveAccount.status === "NOT_CREATED" &&
      !securewaveAccount.accountNumber
    ) {
      missingProviders.push("SECUREWAVENG");
    }
    if (missingProviders.length > 0 && customer.status === "ACTIVE") {
      try {
        const dualProvisioning = require("../services/dualVirtualAccountProvisioning.service");
        dualProvisioning.queueDualProvisioningForCustomer(customer._id, {
          source: "DASHBOARD_LOAD",
          providers: missingProviders,
        });
      } catch (_) {}
    }

    const hasAnyActiveAccount =
      hasActiveAccount ||
      (paystackAccount.status === "ACTIVE" && Boolean(paystackAccount.accountNumber)) ||
      (securewaveAccount.status === "ACTIVE" && Boolean(securewaveAccount.accountNumber));

    return res.status(200).json({
      success: true,
      message: hasAnyActiveAccount
        ? "Virtual account fetched successfully."
        : "Virtual account has not been created yet.",
      data: {
        hasVirtualAccount: hasAnyActiveAccount,
        consentRecorded,
        customerName: customer.fullName,
        virtualAccount,
        availableProviders,
        accountsByProvider: {
          PAYSTACK: paystackAccount,
          SECUREWAVENG: securewaveAccount,
        },
      },
    });
  } catch (error) {
    logProviderFailure("securewave.virtual_account.read_failed", error);

    return res.status(500).json({
      success: false,
      message:
        "Unable to fetch virtual account.",
    });
  }
};

/*
 * POST /api/securewave/virtual-account/authorize-consent
 * One-time explicit in-app customer authorization that automatically starts provisioning.
 */
exports.authorizeVirtualAccountConsent = async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }
    if (req.body?.consentAccepted !== true) {
      return res.status(400).json({
        success: false,
        message: "Please confirm authorization (consentAccepted: true) to proceed.",
      });
    }
    const dualProvisioning = require("../services/dualVirtualAccountProvisioning.service");
    const out = await dualProvisioning.recordCustomerVirtualAccountConsent({
      userId,
      source: String(req.body?.source || "IN_APP_PROMPT").slice(0, 40),
    });
    const updatedUser = await User.findById(userId)
      .select("fullName virtualAccount virtualAccountConsent virtualAccountsByProvider")
      .lean();
    const psRec = dualProvisioning.getProviderAccountRecord(updatedUser, "PAYSTACK");
    const swRec = dualProvisioning.getProviderAccountRecord(updatedUser, "SECUREWAVENG");

    return res.status(200).json({
      success: true,
      message: "Authorization saved and virtual account provisioning completed.",
      data: {
        consentRecorded: true,
        consentRecordedAt: out.consentRecordedAt,
        provisioningResults: out.results,
        accountsByProvider: {
          PAYSTACK: formatVirtualAccount(psRec),
          SECUREWAVENG: formatVirtualAccount(swRec),
        },
      },
    });
  } catch (error) {
    logProviderFailure("securewave.virtual_account.authorize_consent_failed", error);
    return res.status(error?.statusCode || 500).json({
      success: false,
      message: error?.message || "Unable to complete virtual account authorization.",
    });
  }
};

/*
 * POST /api/securewave/validate-account-name
 */
exports.validateAccountName = async (req, res) => {
  try {
    const bankCode = String(
      req.body.bankCode ||
        req.body.bank_code ||
        ""
    ).trim();

    const accountNumber = String(
      req.body.accountNumber ||
        req.body.account_number ||
        ""
    ).trim();

    if (!bankCode || !accountNumber) {
      return res.status(400).json({
        success: false,
        message:
          "Bank code and account number are required.",
      });
    }

    if (!/^\d+$/.test(bankCode)) {
      return res.status(400).json({
        success: false,
        message: "Bank code is invalid.",
      });
    }

    if (!/^\d{10}$/.test(accountNumber)) {
      return res.status(400).json({
        success: false,
        message:
          "Account number must be exactly 10 digits.",
      });
    }

    const response = await validateAccountName({
      bankCode,
      accountNumber,
    });
    if (response?.success === false || response?.status === false ||
        ["failed", "error"].includes(String(response?.status || "").toLowerCase())) {
      throw new Error("Provider account validation rejected.");
    }

    return res.status(200).json({
      success: true,
      ...response,
    });
  } catch (error) {
    logProviderFailure("securewave.account_validation.failed", error);

    return res
      .status(503)
      .json({
        success: false,
        message: "Account verification is temporarily unavailable. Please try again later.",
      });
  }
};

/*
 * POST /api/securewave/virtual-account
 */
exports.generateVirtualAccount = async (
  req,
  res
) => {
  let customer = null;
  let attemptId = null;

  try {
    const authenticatedUserId =
      getAuthenticatedUserId(req);

    if (!authenticatedUserId) {
      return res.status(401).json({
        success: false,
        message: "Authentication is required.",
      });
    }

    customer = await User.findById(
      authenticatedUserId
    ).select("+virtualAccount.creationAttemptId");

    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Customer account not found.",
      });
    }

    if (customer.status !== "ACTIVE" || customer.isDeleted || customer.deletedAt) {
      return res.status(403).json({
        success: false,
        message:
          "Only active customers can create a virtual account.",
      });
    }

    if (customer.role !== "CUSTOMER") {
      return res.status(403).json({
        success: false,
        message:
          "Virtual accounts are currently available to customers only.",
      });
    }

    const requestedProvider = String(req.body?.provider || "")
      .trim()
      .toUpperCase();

    if (requestedProvider && !["SECUREWAVENG", "PAYSTACK"].includes(requestedProvider)) {
      return res.status(400).json({
        success: false,
        message: "Selected funding provider is not available.",
      });
    }

    // Independent Paystack selection path:
    // - Never deletes, replaces, or modifies an existing SecureWaveNG virtual account.
    // - Only permitted when Paystack is approved, configured, enabled, and healthy.
    if (requestedProvider === "PAYSTACK") {
      const availableProviders = await getCustomerAvailableFundingProviders();
      if (!availableProviders.some((p) => p.provider === "PAYSTACK")) {
        return res.status(503).json({
          success: false,
          message: "Paystack Dedicated Virtual Accounts are currently unavailable.",
        });
      }

      const existingPaystack =
        customer.virtualAccountsByProvider?.PAYSTACK?.accountNumber
          ? customer.virtualAccountsByProvider.PAYSTACK
          : String(customer.virtualAccount?.provider || "").toUpperCase() === "PAYSTACK" &&
              customer.virtualAccount?.accountNumber
            ? customer.virtualAccount
            : null;

      if (existingPaystack?.accountNumber) {
        return res.status(200).json({
          success: true,
          message: "Paystack Dedicated Virtual Account already exists.",
          data: formatVirtualAccount(existingPaystack),
        });
      }

      const email = String(customer.email || "").trim().toLowerCase();
      const phoneNumber = String(customer.phone || "").trim();
      const fullName = String(customer.fullName || "").trim().replace(/\s+/g, " ");
      if (!email) {
        return res.status(400).json({
          success: false,
          message: "Please add an email address to your profile before creating a virtual account.",
        });
      }
      const nameParts = fullName.split(" ").filter(Boolean);
      const firstName = nameParts[0] || "ServicePay";
      const lastName = nameParts.slice(1).join(" ") || firstName;

      const paystackAttemptId = randomUUID();
      const paystackClaim = await User.findOneAndUpdate(
        {
          _id: authenticatedUserId,
          role: "CUSTOMER",
          status: "ACTIVE",
          isDeleted: { $ne: true },
          deletedAt: null,
          $or: [
            { "virtualAccountsByProvider.PAYSTACK.status": { $exists: false } },
            {
              "virtualAccountsByProvider.PAYSTACK.status": {
                $in: [
                  null,
                  "NOT_CREATED",
                  "FAILED",
                  "CONSENT_REQUIRED",
                  "KYC_REQUIRED",
                  "MISSING_CUSTOMER_INFORMATION",
                  "IDENTITY_VERIFICATION_REQUIRED",
                  "PROVIDER_UNAVAILABLE",
                  "PROVIDER_LIMIT_REACHED",
                ],
              },
            },
          ],
          "virtualAccountsByProvider.PAYSTACK.accountNumber": { $in: [null, ""] },
        },
        {
          $set: {
            "virtualAccountsByProvider.PAYSTACK.provider": "PAYSTACK",
            "virtualAccountsByProvider.PAYSTACK.status": "PENDING",
            "virtualAccountsByProvider.PAYSTACK.creationAttemptId": paystackAttemptId,
            "virtualAccountsByProvider.PAYSTACK.failureReason": null,
            "virtualAccountsByProvider.PAYSTACK.updatedAt": new Date(),
          },
        },
        { new: true }
      );

      if (!paystackClaim) {
        const latest = await User.findById(authenticatedUserId).select(
          "virtualAccount virtualAccountsByProvider"
        );
        const latestPs = latest?.virtualAccountsByProvider?.PAYSTACK;
        if (latestPs?.accountNumber) {
          return res.status(200).json({
            success: true,
            message: "Paystack Dedicated Virtual Account already exists.",
            data: formatVirtualAccount(latestPs),
          });
        }
        return res.status(409).json({
          success: false,
          message:
            "A Paystack virtual account request is already in progress. Please wait a moment and tap Check Account Status.",
        });
      }

      const paystackAdapter = getAdapter("PAYSTACK");
      const KycProfile = require("../models/kycProfile.model");
      const kycProfile = await KycProfile.findOne({ user: customer._id }).lean().catch(() => null);

      let created;
      try {
        created = await paystackAdapter.createVirtualAccount({
          customer,
          kycProfile,
          consentAccepted: req.body?.consentAccepted === true,
          customerBvn: req.body?.bvn || null,
          bankAccountNumber: req.body?.bankAccountNumber || null,
          bankCode: req.body?.bankCode || null,
          firstName,
          lastName,
          email,
          phoneNumber,
        });
      } catch (psError) {
        logProviderFailure("paystack.virtual_account.failed", psError, paystackAttemptId, "PAYSTACK");

        // On uncertain/timeout failure, check Paystack before leaving the attempt pending or failed
        if (psError?.definitePreCreationRejection !== true) {
          try {
            const lookup = await paystackAdapter.checkAccountStatus({
              email,
              providerCustomerId: customer.virtualAccountsByProvider?.PAYSTACK?.providerCustomerId || null,
            });
            if (lookup?.supported && lookup?.authoritative && lookup?.exists === true && lookup.account) {
              created = lookup.account;
            } else if (lookup?.supported && lookup?.authoritative && lookup?.exists === false) {
              await User.updateOne(
                {
                  _id: authenticatedUserId,
                  "virtualAccountsByProvider.PAYSTACK.creationAttemptId": paystackAttemptId,
                },
                {
                  $set: {
                    "virtualAccountsByProvider.PAYSTACK.status": "FAILED",
                    "virtualAccountsByProvider.PAYSTACK.failureReason": psError?.code || "PAYSTACK_API_ERROR",
                    "virtualAccountsByProvider.PAYSTACK.updatedAt": new Date(),
                  },
                }
              );
              const mapped = mapPaystackCustomerError(psError);
              return res.status(mapped.status).json({
                success: false,
                code: psError?.code || "PAYSTACK_API_ERROR",
                message: mapped.message,
              });
            }
          } catch (_) {
            // Keep PENDING when status lookup is inconclusive to prevent duplicate accounts
          }
        }

        if (!created) {
          const definite = psError?.definitePreCreationRejection === true;
          await User.updateOne(
            {
              _id: authenticatedUserId,
              "virtualAccountsByProvider.PAYSTACK.creationAttemptId": paystackAttemptId,
            },
            {
              $set: {
                "virtualAccountsByProvider.PAYSTACK.status": definite ? "FAILED" : "PENDING",
                "virtualAccountsByProvider.PAYSTACK.failureReason":
                  psError?.code || (definite ? "PAYSTACK_REJECTED" : "PROVIDER_OUTCOME_UNCONFIRMED"),
                "virtualAccountsByProvider.PAYSTACK.updatedAt": new Date(),
              },
            }
          );
          const mapped = mapPaystackCustomerError(psError);
          return res.status(mapped.status).json({
            success: false,
            code: psError?.code || "PAYSTACK_API_ERROR",
            message: mapped.message,
          });
        }
      }

      const paystackRecord = {
        provider: "PAYSTACK",
        accountNumber: created.accountNumber,
        accountName: created.accountName || fullName,
        bankName: created.bankName || null,
        bankCode: created.bankCode || null,
        accountReference: created.accountReference || undefined,
        customerReference: created.customerReference || undefined,
        providerAccountId: created.providerAccountId || null,
        providerCustomerId: created.providerCustomerId || null,
        status: "ACTIVE",
        creationAttemptId: paystackAttemptId,
        failureReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const updateDoc = {
        "virtualAccountsByProvider.PAYSTACK": paystackRecord,
      };
      // Only mirror to top-level virtualAccount when the customer has no existing account
      // so existing SecureWaveNG virtual accounts are NEVER touched or replaced.
      if (!customer.virtualAccount?.accountNumber) {
        updateDoc.virtualAccount = {
          ...paystackRecord,
          consentRecordedAt:
            customer.virtualAccount?.consentRecordedAt ||
            (req.body?.consentAccepted === true ? new Date() : undefined),
        };
      } else if (req.body?.consentAccepted === true && !customer.virtualAccount?.consentRecordedAt) {
        updateDoc["virtualAccount.consentRecordedAt"] = new Date();
      }

      await User.updateOne({ _id: authenticatedUserId }, { $set: updateDoc });

      return res.status(201).json({
        success: true,
        message: "Paystack Dedicated Virtual Account created successfully.",
        data: formatVirtualAccount(paystackRecord),
      });
    }

    if (
      customer.virtualAccount?.accountNumber
    ) {
      return res.status(200).json({
        success: true,
        message:
          "Virtual account already exists.",
        data: formatVirtualAccount(
          customer.virtualAccount
        ),
      });
    }

    const account = customer.virtualAccount || {};
    const priorIdentity = account.customerReference || account.providerCustomerId ||
      account.createdAt || account.isDeleted || account.deletedAt || account.deletedBy;
    const incompleteAttempt = (!account.status || account.status === "NOT_CREATED") &&
      (account.creationAttemptId || account.failureReason || account.updatedAt);
    const unknownState = account.status &&
      !["NOT_CREATED", "FAILED", "PENDING", "ACTIVE", "DISABLED"].includes(account.status);
    // A legacy default status is not evidence that an earlier creation never ran.
    // Do not erase or replay incomplete attempts, including hidden claim IDs.
    if (priorIdentity || incompleteAttempt || unknownState) {
      return res.status(409).json({
        success: false,
        message: VIRTUAL_ACCOUNT_UNAVAILABLE,
      });
    }

    if (
      customer.virtualAccount?.status ===
      "PENDING" ||
      customer.virtualAccount?.status === "ACTIVE" ||
      customer.virtualAccount?.status === "DISABLED" ||
      (customer.virtualAccount?.status === "FAILED" &&
        !safeProvisioningFailure(customer.virtualAccount?.failureReason))
    ) {
      return res.status(409).json({
        success: false,
        message:
          VIRTUAL_ACCOUNT_UNAVAILABLE,
      });
    }

    const email = String(
      customer.email || ""
    )
      .trim()
      .toLowerCase();

    const phoneNumber = String(
      customer.phone || ""
    ).trim();

    const fullName = String(
      customer.fullName || ""
    )
      .trim()
      .replace(/\s+/g, " ");

    if (!email) {
      return res.status(400).json({
        success: false,
        message:
          "Please add an email address to your profile before creating a virtual account.",
      });
    }

    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
        email
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "The email address on your profile is invalid.",
      });
    }

    if (!/^\d{11}$/.test(phoneNumber)) {
      return res.status(400).json({
        success: false,
        message:
          "The phone number on your profile must contain exactly 11 digits.",
      });
    }

    const nameParts = fullName.split(" ");

    const firstName =
      nameParts.shift() || "ServicePay";

    const lastName =
      nameParts.join(" ").trim() ||
      firstName;

    attemptId = randomUUID();
    const claim = await User.findOneAndUpdate(
      {
        _id: authenticatedUserId,
        role: "CUSTOMER",
        status: "ACTIVE",
        isDeleted: { $ne: true },
        deletedAt: null,
        $and: [
          { $or: [
            { "virtualAccount.accountNumber": { $exists: false } },
            { "virtualAccount.accountNumber": { $in: [null, ""] } },
          ] },
          { "virtualAccount.status": { $nin: ["PENDING", "ACTIVE", "DISABLED"] } },
          ...["customerReference", "providerCustomerId", "createdAt", "deletedBy"].map(field => ({
            $or: [
              { [`virtualAccount.${field}`]: { $exists: false } },
              { [`virtualAccount.${field}`]: { $in: [null, ""] } },
            ],
          })),
          { "virtualAccount.isDeleted": { $ne: true } },
          { "virtualAccount.deletedAt": null },
          ...(account.status === "FAILED"
            ? [
              { "virtualAccount.status": "FAILED" },
              { "virtualAccount.failureReason": account.failureReason },
            ]
            : [
              { "virtualAccount.status": { $in: ["NOT_CREATED", null, ""] } },
              ...["creationAttemptId", "failureReason", "updatedAt"].map(field => ({
                $or: [
                  { [`virtualAccount.${field}`]: { $exists: false } },
                  { [`virtualAccount.${field}`]: { $in: [null, ""] } },
                ],
              })),
            ]),
        ],
      },
      { $set: {
        "virtualAccount.provider": "SECUREWAVENG",
        "virtualAccount.status": "PENDING",
        "virtualAccount.creationAttemptId": attemptId,
        "virtualAccount.failureReason": null,
        "virtualAccount.updatedAt": new Date(),
      } },
      { new: true, runValidators: true }
    );
    if (!claim) {
      attemptId = null;
      const current = await User.findById(authenticatedUserId);
      if (current?.virtualAccount?.accountNumber) {
        return res.status(200).json({
          success: true,
          message: "Virtual account already exists.",
          data: formatVirtualAccount(current.virtualAccount),
        });
      }
      return res.status(409).json({ success: false, message: VIRTUAL_ACCOUNT_UNAVAILABLE });
    }
    customer = claim;

    /*
     * Route through the modular virtual-account provider orchestrator
     * (default priority: SecureWaveNG -> Fincra -> Paystack).
     */
    const orchestrationResult = await generateVirtualAccountWithFallback({
      customer,
      attemptId,
      email,
      firstName,
      lastName,
      phoneNumber,
      customerBvn: req.body?.bvn || null,
      consentAccepted: req.body?.consentAccepted === true,
      bankAccountNumber: req.body?.bankAccountNumber || null,
      bankCode: req.body?.bankCode || null,
      preferredProvider: requestedProvider || null,
    });

    const virtualAccount = orchestrationResult.account;
    const resolvedProvider = orchestrationResult.provider || "SECUREWAVENG";

    const confirmedAccount = {
      provider: resolvedProvider,

      accountNumber:
        virtualAccount.accountNumber,

      accountName:
        virtualAccount.accountName ||
        fullName,

      bankName:
        virtualAccount.bankName || null,

      bankCode:
        virtualAccount.bankCode || null,

      customerReference:
        virtualAccount.customerReference ||
        undefined,

      accountReference:
        virtualAccount.accountReference ||
        virtualAccount.customerReference ||
        undefined,

      providerAccountId:
        virtualAccount.providerAccountId ||
        null,

      providerCustomerId:
        virtualAccount.providerCustomerId ||
        null,

      ...(req.body?.consentAccepted === true
        ? { consentRecordedAt: customer.virtualAccount?.consentRecordedAt || new Date() }
        : customer.virtualAccount?.consentRecordedAt
          ? { consentRecordedAt: customer.virtualAccount.consentRecordedAt }
          : {}),

      status: "ACTIVE",

      failureReason: null,

      createdAt:
        customer.virtualAccount?.createdAt ||
        new Date(),

      updatedAt: new Date(),
      creationAttemptId: attemptId,
    };

    const persisted = await User.findOneAndUpdate(
      {
        _id: authenticatedUserId,
        "virtualAccount.status": "PENDING",
        "virtualAccount.creationAttemptId": attemptId,
        $or: [
          { "virtualAccount.accountNumber": { $exists: false } },
          { "virtualAccount.accountNumber": { $in: [null, ""] } },
        ],
      },
      { $set: { virtualAccount: confirmedAccount } },
      { new: true, runValidators: true }
    );
    if (!persisted) {
      const current = await User.findById(authenticatedUserId);
      if (current?.virtualAccount?.accountNumber) {
        return res.status(200).json({
          success: true,
          message: "Virtual account already exists.",
          data: formatVirtualAccount(current.virtualAccount),
        });
      }
      throw new Error("Confirmed account persistence needs reconciliation.");
    }

    return res.status(201).json({
      success: true,
      message: "Virtual account created successfully.",
      data: formatVirtualAccount(
        persisted.virtualAccount
      ),
    });
  } catch (error) {
    logProviderFailure("securewave.virtual_account.failed", error, attemptId);

    if (customer && attemptId) {
      try {
        // A timeout, malformed response, crash or failed persistence is not proof
        // that no bank account was created. Keep its durable claim non-retryable.
        const accessRejected = Boolean(error.providerResponse) &&
          error.statusCode >= 400 && error.statusCode < 500 &&
          /not whitelisted|unauthorized|invalid api key/i.test(String(error.message || ""));
        const configurationUnavailable = (!error.providerResponse && error.statusCode === 503 &&
          safeProvisioningFailure(error.message)) ||
          error.code === "PROVIDER_DISABLED" ||
          error.code === "CONFIGURATION_UNAVAILABLE";
        const definiteRejection = accessRejected || configurationUnavailable ||
          error.definitePreCreationRejection === true;
        await User.updateOne(
          {
            _id: getAuthenticatedUserId(req),
            "virtualAccount.status": "PENDING",
            "virtualAccount.creationAttemptId": attemptId,
          },
          { $set: {
            "virtualAccount.status": definiteRejection ? "FAILED" : "PENDING",
            "virtualAccount.failureReason": definiteRejection
              ? (accessRejected ? "PROVIDER_ACCESS_REJECTED" : "CONFIGURATION_UNAVAILABLE")
              : "PROVIDER_OUTCOME_UNCONFIRMED",
            "virtualAccount.updatedAt": new Date(),
          } },
          { runValidators: true }
        );
      } catch (saveError) {
        logProviderFailure("securewave.virtual_account.failure_persistence_failed", saveError, attemptId);
      }
    }

    return res
      .status(503)
      .json({
        success: false,
        message: VIRTUAL_ACCOUNT_UNAVAILABLE,
      });
  }
};