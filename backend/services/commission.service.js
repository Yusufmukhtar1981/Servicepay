const mongoose = require("mongoose");
const commissionControl = require("../config/commissionControl");

const Commission = require("../models/commission.model");
const ProductCommission = require(
  "../models/productCommission.model"
);
const User = require("../models/user.model");

const roundMoney = (value) => {
  const amount = Number(value || 0);

  if (!Number.isFinite(amount)) {
    return 0;
  }

  return Math.round(
    (amount + Number.EPSILON) * 100
  ) / 100;
};

const normalizeText = (value) => {
  return String(value || "")
    .trim()
    .toUpperCase();
};

const normalizeObjectId = (value) => {
  if (!value) {
    return null;
  }

  const rawValue =
    typeof value === "object" && value._id
      ? value._id
      : value;

  if (
    !mongoose.Types.ObjectId.isValid(rawValue)
  ) {
    return null;
  }

  return new mongoose.Types.ObjectId(rawValue);
};

const getCustomerHierarchy = async (customer, session = null) => {
  const customerId = normalizeObjectId(
    customer?._id || customer
  );

  if (!customerId) {
    throw new Error(
      "A valid customer is required."
    );
  }

  const customerDocument =
    customer && customer._id
      ? customer
      : await (session
          ? User.findById(customerId).session(session)
          : User.findById(customerId)).select("agentId stateManagerId zonalManagerId");

  if (!customerDocument) {
    throw new Error("Customer not found.");
  }

  let agentId = normalizeObjectId(
    customerDocument.agentId
  );

  let stateManagerId = normalizeObjectId(
    customerDocument.stateManagerId
  );

  let zonalManagerId = normalizeObjectId(
    customerDocument.zonalManagerId
  );

  /*
   * Idan State Manager ko Zonal Manager
   * ba su cikin customer record,
   * mu duba Agent record.
   */
  if (
    agentId &&
    (!stateManagerId || !zonalManagerId) &&
    !customerDocument.hierarchyFrozen
  ) {
    const agentQuery = User.findById(agentId).select("stateManagerId zonalManagerId");
    const agent = await (session ? agentQuery.session(session) : agentQuery);

    if (agent) {
      stateManagerId =
        stateManagerId ||
        normalizeObjectId(
          agent.stateManagerId
        );

      zonalManagerId =
        zonalManagerId ||
        normalizeObjectId(
          agent.zonalManagerId
        );
    }
  }

  /*
   * Idan akwai State Manager amma babu
   * Zonal Manager, mu duba State Manager.
   */
  if (
    stateManagerId &&
    !zonalManagerId &&
    !customerDocument.hierarchyFrozen
  ) {
    const stateManagerQuery = User.findById(stateManagerId).select("zonalManagerId");
    const stateManager = await (session
      ? stateManagerQuery.session(session)
      : stateManagerQuery);

    if (stateManager) {
      zonalManagerId =
        normalizeObjectId(
          stateManager.zonalManagerId
        );
    }
  }

  return {
    customerId,
    agentId,
    stateManagerId,
    zonalManagerId,
  };
};

const getProductCommissionSetting =
  async ({
    serviceType,
    productCode,
    session = null,
  }) => {
    const normalizedServiceType =
      normalizeText(serviceType);

    const normalizedProductCode =
      normalizeText(productCode);

    if (!normalizedServiceType) {
      throw new Error(
        "serviceType is required."
      );
    }

    if (!normalizedProductCode) {
      throw new Error(
        "productCode is required."
      );
    }

    const query = ProductCommission.findOne({
      serviceType:
        normalizedServiceType,
      productCode:
        normalizedProductCode,
      isActive: true,
    });
    return session ? query.session(session) : query;
  };

const buildCommissionRecord = ({
  transaction,
  customerId,
  beneficiaryId,
  beneficiaryRole,
  serviceType,
  productCode,
  productName,
  transactionAmount,
  providerCost,
  netProfit,
  commissionAmount,
  status,
  description,
  metadata,
}) => {
  return {
    transactionId: transaction._id,
    customerId,
    beneficiaryId,
    beneficiaryRole,
    serviceType,
    transactionReference:
      transaction.reference ||
      transaction.transactionReference ||
      String(transaction._id),

    transactionAmount,
    providerCost,
    netProfit,

    /*
     * Wannan field yana nan a tsohon
     * Commission Model, amma ba ma amfani
     * da percentage yanzu.
     */
    commissionRate: 0,

    commissionAmount,
    status,

    description:
      description ||
      `${beneficiaryRole} commission for ${productName}`,

    availableAt:
      status === "AVAILABLE"
        ? new Date()
        : null,

    metadata: {
      ...metadata,
      productCode,
      productName,
      commissionType: "FIXED_AMOUNT",
    },
  };
};

const buildTelecomAbodeDataCommissionRecords = async ({
  transaction,
  customer,
  metadata = {},
  session = null,
}) => {
  if (!commissionControl.enabled()) return { records: [], disabled: true };
  if (!transaction?._id || normalizeText(transaction.status) !== "SUCCESSFUL") {
    return { configured: false, records: [] };
  }
  if (transaction.providerResponse?.profitSharingAdmissionId === String(transaction._id) ||
      await require("./profitSharing.company").ownsTransaction(transaction, session)) {
    return { configured: false, records: [], custody: "PROFIT_SHARING" };
  }
  if (transaction.providerResponse?.dataSuccessEffects?.commission?.accountingReview?.required) {
    throw Object.assign(new Error("Historical supplier evidence requires authorized review."), {
      code: "DATA_COMMISSION_SUPPLIER_COST_UNVERIFIED",
    });
  }
  const setting = await getProductCommissionSetting({
    serviceType: "DATA",
    productCode: "DATA",
    session,
  });
  if (!setting) return { configured: false, records: [] };

  const transactionAmount = roundMoney(transaction.amount);
  // Telecom Abode DATA admission persists the verified catalogue cost.
  // Missing/corrupt cost must never turn gross sales into distributable profit.
  const rawProviderCost = transaction.providerResponse?.providerPrice;
  if (
    typeof rawProviderCost !== "number" ||
    !Number.isFinite(rawProviderCost) ||
    rawProviderCost < 0.01 ||
    rawProviderCost > transactionAmount
  ) {
    const error = new Error("Telecom Abode DATA commission requires a valid persisted provider cost.");
    error.code = "DATA_COMMISSION_INVALID_PROVIDER_COST";
    throw error;
  }
  const providerCost = roundMoney(rawProviderCost);
  const netProfit = roundMoney(transactionAmount - providerCost);

  // A catalogue/sale equality is not an independently verified zero supplier
  // margin. Never silently complete old jobs or manufacture a payable budget.
  // Keep the no-profit review separate from an over-budget allocation error.
  if (netProfit === 0) {
    throw Object.assign(new Error("Recorded zero margin requires supplier-cost review."), {
      code: "DATA_COMMISSION_NO_PROFIT_REVIEW",
    });
  }
  for (const value of [setting.agentCommission, setting.stateCommission, setting.zonalCommission]) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw Object.assign(new Error("Invalid DATA commission configuration."), {
        code: "DATA_COMMISSION_INVALID_RULE",
      });
    }
  }
  // Legacy rules have no immutable version history. Today's mutable setting
  // cannot authorize a historical award, even when the source purchase worked.
  if (!setting.updatedAt || !transaction.createdAt ||
      !Number.isFinite(+new Date(setting.updatedAt)) ||
      !Number.isFinite(+new Date(transaction.createdAt)) ||
      +new Date(setting.updatedAt) > +new Date(transaction.createdAt)) {
    throw Object.assign(new Error("Historical DATA commission rule is unverified."), {
      code: "DATA_COMMISSION_HISTORICAL_RULE_UNVERIFIED",
    });
  }
  if (!transaction.hierarchyCapturedAt) {
    throw Object.assign(new Error("Historical DATA commission hierarchy is unverified."), {
      code: "DATA_COMMISSION_HIERARCHY_UNVERIFIED",
    });
  }
  const agentAmount = roundMoney(setting.agentCommission);
  const stateAmount = roundMoney(setting.stateCommission);
  const zonalAmount = roundMoney(setting.zonalCommission);
  const configuredCommissionTotal = roundMoney(
    agentAmount + stateAmount + zonalAmount,
  );
  if (configuredCommissionTotal > netProfit) {
    throw Object.assign(new Error(
      `Configured commissions ₦${configuredCommissionTotal} exceed net profit ₦${netProfit}.`,
    ), { code: "DATA_COMMISSION_BUDGET_EXCEEDS_MARGIN" });
  }

  const hierarchy = await getCustomerHierarchy({
    _id: transaction.customerId, agentId: transaction.agentId || null,
    stateManagerId: transaction.stateManagerId || null,
    zonalManagerId: transaction.zonalManagerId || null, hierarchyFrozen: true,
  }, session);
  const allocations = [];
  let distributedToManagers = 0;
  if (hierarchy.agentId && agentAmount > 0) {
    allocations.push({
      beneficiaryRole: "AGENT",
      beneficiaryId: hierarchy.agentId,
      commissionAmount: agentAmount,
    });
    distributedToManagers += agentAmount;
  }
  if (hierarchy.stateManagerId && stateAmount > 0) {
    allocations.push({
      beneficiaryRole: "STATE_MANAGER",
      beneficiaryId: hierarchy.stateManagerId,
      commissionAmount: stateAmount,
    });
    distributedToManagers += stateAmount;
  }
  if (hierarchy.zonalManagerId && zonalAmount > 0) {
    allocations.push({
      beneficiaryRole: "ZONAL_MANAGER",
      beneficiaryId: hierarchy.zonalManagerId,
      commissionAmount: zonalAmount,
    });
    distributedToManagers += zonalAmount;
  }
  const headOfficeProfit = roundMoney(netProfit - roundMoney(distributedToManagers));
  allocations.unshift({
    beneficiaryRole: "HEAD_OFFICE",
    beneficiaryId: null,
    commissionAmount: headOfficeProfit,
  });

  const records = allocations
    .filter((allocation) => allocation.commissionAmount > 0)
    .map((allocation) => buildCommissionRecord({
      transaction,
      customerId: hierarchy.customerId,
      beneficiaryId: allocation.beneficiaryId,
      beneficiaryRole: allocation.beneficiaryRole,
      serviceType: "DATA",
      productCode: "DATA",
      productName: setting.productName,
      transactionAmount,
      providerCost,
      netProfit,
      commissionAmount: allocation.commissionAmount,
      status: "AVAILABLE",
      description: "Data purchase commission",
      metadata: {
        ...metadata,
        configuredAgentCommission: agentAmount,
        configuredStateCommission: stateAmount,
        configuredZonalCommission: zonalAmount,
        productCommissionSettingId: setting._id,
      },
    }));
  return { configured: true, records };
};

const saveCommissionRecord = async (record) => {
  try {
    /*
     * Commission.create() yana bari unique index ya tabbatar
     * cewa transaction ɗaya ba zai ba mutum commission sau biyu ba.
     */
    const savedCommission = await Commission.create(record);

    const beneficiaryId = record.beneficiaryId;
    const commissionAmount = roundMoney(record.commissionAmount);

    if (
      beneficiaryId &&
      commissionAmount > 0 &&
      normalizeText(record.status) === "AVAILABLE"
    ) {
      const updatedBeneficiary = await User.findByIdAndUpdate(
        beneficiaryId,
        {
          $inc: {
            walletBalance: commissionAmount,
            commissionBalance: commissionAmount,
          },
        },
        {
          new: true,
          runValidators: true,
        }
      );

      if (!updatedBeneficiary) {
        /*
         * Idan beneficiary bai samu ba, mu cire commission record
         * domin kada history ya nuna an biya alhali wallet bai karu ba.
         */
        await Commission.deleteOne({
          _id: savedCommission._id,
        });

        throw new Error(
          "Commission beneficiary account was not found."
        );
      }
    }

    return savedCommission;
  } catch (error) {
    /*
     * MongoDB duplicate key error.
     * Wannan yana nufin an riga an credit wannan beneficiary
     * daga wannan transaction, saboda haka kada wallet ya sake karuwa.
     */
    if (error && error.code === 11000) {
      const existingCommission = await Commission.findOne({
        transactionId: record.transactionId,
        beneficiaryRole: record.beneficiaryRole,
        beneficiaryId: record.beneficiaryId || null,
      });

      if (existingCommission) {
        return existingCommission;
      }
    }

    throw error;
  }
};

const distributeCommission = async ({
  transaction,
  customer,
  serviceType,
  productCode,
  providerCost = 0,
  netProfit,
  status = "AVAILABLE",
  description = "",
  metadata = {},
  planOnly = false,
  session = null,
  settingSnapshot = null,
}) => {
  if (!commissionControl.enabled()) return commissionControl.skipped({
    success: true, distributed: false, commissions: [], records: [],
  });
  if (!transaction?._id) {
    throw new Error(
      "A saved transaction is required."
    );
  }
  if (transaction.providerResponse?.profitSharingAdmissionId === String(transaction._id) ||
      await require("./profitSharing.company").ownsTransaction(transaction, session)) {
    return { success: true, distributed: false, commissions: [], custody: "PROFIT_SHARING" };
  }

  const transactionStatus =
    normalizeText(transaction.status);

  if (
    transactionStatus !== "SUCCESSFUL"
  ) {
    return {
      success: false,
      distributed: false,
      message:
        "Commission is only created for successful transactions.",
      commissions: [],
    };
  }

  const normalizedServiceType =
    normalizeText(
      serviceType ||
      transaction.serviceType ||
      transaction.type
    );

  const normalizedProductCode =
    normalizeText(productCode);

  const setting =
    settingSnapshot || await getProductCommissionSetting({
      serviceType:
        normalizedServiceType,
      productCode:
        normalizedProductCode,
      session,
    });

  if (!setting) {
    return {
      success: false,
      distributed: false,
      message:
        "No active commission setting was found for this product.",
      commissions: [],
    };
  }

  const transactionAmount =
    roundMoney(transaction.amount);

  const normalizedProviderCost =
    roundMoney(providerCost);

  const calculatedNetProfit =
    netProfit === undefined ||
    netProfit === null
      ? roundMoney(
          transactionAmount -
          normalizedProviderCost
        )
      : roundMoney(netProfit);

  if (calculatedNetProfit <= 0) {
    return {
      success: false,
      distributed: false,
      message:
        "Net profit is zero or negative.",
      commissions: [],
    };
  }

  const agentAmount = roundMoney(
    setting.agentCommission
  );

  const stateAmount = roundMoney(
    setting.stateCommission
  );

  const zonalAmount = roundMoney(
    setting.zonalCommission
  );

  const configuredCommissionTotal =
    roundMoney(
      agentAmount +
      stateAmount +
      zonalAmount
    );

  /*
   * Kariyar kada commissions su fi
   * ribar product.
   */
  if (
    configuredCommissionTotal >
    calculatedNetProfit
  ) {
    throw new Error(
      `Configured commissions ₦${configuredCommissionTotal} exceed net profit ₦${calculatedNetProfit}.`
    );
  }

  const hierarchy =
    await getCustomerHierarchy(customer, session);

  const allocations = [];

  let distributedToManagers = 0;

  if (
    hierarchy.agentId &&
    agentAmount > 0
  ) {
    allocations.push({
      beneficiaryRole: "AGENT",
      beneficiaryId:
        hierarchy.agentId,
      commissionAmount:
        agentAmount,
    });

    distributedToManagers +=
      agentAmount;
  }

  if (
    hierarchy.stateManagerId &&
    stateAmount > 0
  ) {
    allocations.push({
      beneficiaryRole:
        "STATE_MANAGER",
      beneficiaryId:
        hierarchy.stateManagerId,
      commissionAmount:
        stateAmount,
    });

    distributedToManagers +=
      stateAmount;
  }

  if (
    hierarchy.zonalManagerId &&
    zonalAmount > 0
  ) {
    allocations.push({
      beneficiaryRole:
        "ZONAL_MANAGER",
      beneficiaryId:
        hierarchy.zonalManagerId,
      commissionAmount:
        zonalAmount,
    });

    distributedToManagers +=
      zonalAmount;
  }

  distributedToManagers =
    roundMoney(
      distributedToManagers
    );

  /*
   * Head Office yana samun:
   *
   * net profit minus commissions da
   * aka bai wa managers.
   *
   * Idan babu Agent, State ko Zone,
   * kasonsu zai kasance a Head Office.
   */
  const headOfficeProfit =
    roundMoney(
      calculatedNetProfit -
      distributedToManagers
    );

  allocations.unshift({
    beneficiaryRole: "HEAD_OFFICE",
    beneficiaryId: null,
    commissionAmount:
      headOfficeProfit,
  });

  const savedCommissions = [];

  for (
    const allocation of allocations
  ) {
    if (
      allocation.commissionAmount <= 0
    ) {
      continue;
    }

    const record =
      buildCommissionRecord({
        transaction,
        customerId:
          hierarchy.customerId,

        beneficiaryId:
          allocation.beneficiaryId,

        beneficiaryRole:
          allocation.beneficiaryRole,

        serviceType:
          normalizedServiceType,

        productCode:
          normalizedProductCode,

        productName:
          setting.productName,

        transactionAmount,
        providerCost:
          normalizedProviderCost,

        netProfit:
          calculatedNetProfit,

        commissionAmount:
          allocation.commissionAmount,

        status,
        description,
        metadata: {
          ...metadata,

          configuredAgentCommission:
            agentAmount,

          configuredStateCommission:
            stateAmount,

          configuredZonalCommission:
            zonalAmount,

          productCommissionSettingId:
            setting._id,
        },
      });

    const saved = planOnly ? record : await saveCommissionRecord(record);

    savedCommissions.push(saved);
  }

  const totalSaved =
    roundMoney(
      savedCommissions.reduce(
        (total, item) =>
          total +
          Number(
            item.commissionAmount || 0
          ),
        0
      )
    );

  return {
    success: true,
    distributed: true,
    ...(planOnly ? { records: savedCommissions } : {}),

    serviceType:
      normalizedServiceType,

    productCode:
      normalizedProductCode,

    productName:
      setting.productName,

    transactionAmount,
    providerCost:
      normalizedProviderCost,

    netProfit:
      calculatedNetProfit,

    configuredCommissions: {
      agent: agentAmount,
      state: stateAmount,
      zonal: zonalAmount,
    },

    distributedToManagers,
    headOfficeProfit,
    totalSaved,
    commissions:
      savedCommissions,
  };
};

const reverseTransactionCommissions =
  async ({
    transactionId,
    reason =
      "Original transaction was reversed.",
  }) => {
    const normalizedTransactionId =
      normalizeObjectId(transactionId);

    if (!normalizedTransactionId) {
      throw new Error(
        "A valid transaction ID is required."
      );
    }

    const result =
      await Commission.updateMany(
        {
          transactionId:
            normalizedTransactionId,

          status: {
            $in: [
              "PENDING",
              "AVAILABLE",
            ],
          },
        },
        {
          $set: {
            status: "REVERSED",
            reversedAt: new Date(),

            "metadata.reversalReason":
              reason,
          },
        }
      );

    return {
      success: true,
      matchedCount:
        result.matchedCount || 0,
      modifiedCount:
        result.modifiedCount || 0,
    };
  };

module.exports = {
  distributeCommission,
  buildTelecomAbodeDataCommissionRecords,
  reverseTransactionCommissions,
  getProductCommissionSetting,
  roundMoney,
};
