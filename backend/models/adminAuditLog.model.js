const mongoose = require("mongoose");

const adminAuditLogSchema =
  new mongoose.Schema(
    {
      actorId: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        required: function () {
          return !(this.actorRole === "SYSTEM" &&
            ["REVENUE_RECOGNIZED", "REVENUE_REVERSED", "REVENUE_ADJUSTED"].includes(this.action) &&
            this.metadata?.revenueLedger === true);
        },
        index: true,
      },

      actorRole: {
        type: String,
        trim: true,
        uppercase: true,
        required: true,
      },

      actorName: {
        type: String,
        trim: true,
        default: "",
      },

      targetUserId: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        default: null,
        index: true,
      },

      targetUserName: {
        type: String,
        trim: true,
        default: "",
      },

      action: {
        type: String,
        trim: true,
        uppercase: true,
        required: true,
        index: true,
        enum: [
          "EXECUTIVE_REPORT_VIEWED",
          "EXECUTIVE_FINANCIAL_REPORT_VIEWED",
          "EXECUTIVE_REPORT_EXPORTED",
          "FINANCIAL_REPORT_VIEWED",
          "FINANCIAL_REPORT_EXPORTED",
          "FINANCIAL_EXPENSE_RECORDED",
          "FINANCIAL_EXPENSE_DEDUP",
          "SMART_SUPPORT_ESCALATED",
          "SMART_SUPPORT_SETTINGS_UPDATED",
          "SMART_SUPPORT_KNOWLEDGE_UPDATED",
          "SMART_SUPPORT_CONVERSATION_VIEWED",
          "USER_PROFILE_UPDATED",
          "VIRTUAL_ACCOUNT_GENERATION_REQUESTED",
          "VIRTUAL_ACCOUNT_GENERATION_RESULT",
          "PROFILE_CONTACT_PROPOSED",
          "PROFILE_CONTACT_WITHDRAWN",
          "PROFILE_CONTACT_NOTICE",
          "USER_STATUS_UPDATED",
          "REVENUE_RECOGNIZED",
          "REVENUE_REVERSED",
          "REVENUE_ADJUSTED",
          "USER_ROLE_UPDATED",
          "TRANSACTION_PIN_RESET",
          "PASSWORD_RESET_REQUESTED",
          "WALLET_CREDITED",
          "TRANSACTION_MANUAL_REFUNDED",
          "TRANSACTION_MANUAL_REFUND_HELD",
          "TRANSACTION_MANUAL_SUCCEEDED",
          "TRANSACTION_RESOLUTION_RECHECK",
          "TRANSACTION_RESOLUTION_RECHECK_RESULT",
          "WALLET_DEBITED",
          "USER_CREATED",
           "HIERARCHY_ASSIGNMENT_UPDATED",
          "KYC_STATUS_UPDATED",
          "ACCOUNT_RECOVERY_EVENT",
          "SERVICE_SETTING_UPDATED",
          "SYSTEM_SETTING_UPDATED",
          "UPDATE_DATA_PROVIDER_CONFIG",
          "UPDATE_PLAN_PROVIDER_ROUTING",
          "BULK_UPDATE_PLAN_PROVIDER_ROUTING",
          "RESET_PLAN_PROVIDER_ROUTING",
          "DATA_PROVIDER_BALANCE_REFRESH",
          "TEST_PROVIDER_CONNECTION",
          "SYNC_VTUGATE_DATA_PLANS",
          "REQUERY_VTUGATE_TRANSACTION",
           "FEATURE_CONTROL_UPDATED",
          "WORKFORCE_STAFF_CREATED",
          "WORKFORCE_STAFF_UPDATED",
          "WORKFORCE_STAFF_STATUS_CHANGED",
          "WORKFORCE_TERRITORY_ASSIGNED",
          "WORKFORCE_TERRITORY_REMOVED",
          "WORKFORCE_SALARY_CONFIG_UPDATED",
          "WORKFORCE_PAYROLL_GENERATED",
          "WORKFORCE_PAYROLL_ADJUSTED",
          "WORKFORCE_PAYROLL_APPROVED",
          "WORKFORCE_PAYROLL_REJECTED",
          "WORKFORCE_PAYROLL_PAID",
          "EMAIL_CAMPAIGN_TESTED",
          "PUSH_CAMPAIGN_QUEUED",
          "MANUAL_PUSH_REQUESTED",
           "AMANA_REQUEST_REVIEWED",
           "AMANA_INFORMATION_REQUESTED",
           "AMANA_PROVIDER_UPDATED",
           "AMANA_PROVIDER_VERIFIED",
           "AMANA_REQUEST_APPROVED",
           "AMANA_REQUEST_REJECTED",
           "AMANA_FUNDING_RECORDED",
           "AMANA_PROVIDER_PAYMENT_RECORDED",
           "AMANA_FULFILMENT_PROOF_ADDED",
           "AMANA_REQUEST_COMPLETED",
           "AMANA_REQUEST_CANCELLED",
           "FINTECH_CASE_CREATED",
          "MANAGEMENT_CUSTOMERS_EXPORTED",
           "FINTECH_CASE_UPDATED",
           "RISK_ALERT_CREATED",
           "RISK_ALERT_UPDATED",
           "FINTECH_OPERATION",
           "SCHEDULED_PAYMENT_CREATED",
           "SCHEDULED_PAYMENT_EXECUTION_REFUSED",
           "SCHEDULED_PAYMENT_UPDATED",
            "SOLAR_PACKAGE_CREATED",
            "SOLAR_PACKAGE_UPDATED",
            "SOLAR_PACKAGE_DELETED",
            "SOLAR_SETTINGS_UPDATED",
            "SOLAR_APPLICATION_STATUS_UPDATED",
            "SOLAR_APPLICATION_APPROVED",
            "SOLAR_RECOVERY_RECORDED",
             "SOLAR_OFFICER_CREATED",
             "SOLAR_OFFICER_STATUS_UPDATED",
             "SOLAR_CUSTOMER_ASSIGNED",
             "SOLAR_CUSTOMER_REASSIGNED",
             "SOLAR_OFFICER_VERIFICATION_RECORDED",
             "SOLAR_OFFICER_RECOMMENDATION_RECORDED",
             "SOLAR_OFFICER_HANDOVER_RECORDED",
             "SOLAR_OFFICER_FOLLOW_UP_RECORDED",
             "SOLAR_OFFICER_RECOVERY_RECOMMENDATION",
             "SOLAR_OFFICER_COMMISSION_CREATED",
             "SOLAR_OFFICER_COMMISSION_REVERSED",
             "SOLAR_OFFICER_WITHDRAWAL_REQUESTED",
             "SOLAR_OFFICER_WITHDRAWAL_APPROVED",
             "SOLAR_OFFICER_WITHDRAWAL_REJECTED",
             "SOLAR_OFFICER_WITHDRAWAL_PAID",
              "TRUST_DISPUTE_RESOLVED",
              "TRUST_PROFILE_RESTRICTED",
              "PHONE_PRODUCT_CREATED",
              "PHONE_PRODUCT_UPDATED",
              "PHONE_APPLICATION_STATUS_UPDATED",
              "PHONE_APPLICATION_APPROVED",
              "PHONE_DEVICE_CREATED",
              "PHONE_DEVICE_ASSIGNED",
              "PHONE_HANDOVER_ACTIVATED",
              "PHONE_RESTRICTION_REQUESTED",
              "PHONE_RESTORE_REQUESTED",
              "PHONE_DEPOSIT_REFUNDED",
              "PHONE_RESERVATION_EXPIRY_RECORDED",
              "PHONE_FINANCING_OFFICER_CREATED",
              "PHONE_FINANCING_OFFICER_UPDATED",
              "PHONE_FINANCING_OFFICER_STATUS_UPDATED",
              "PHONE_APPLICATION_ASSIGNED",
               "BUSINESS_PARTNER_CREATED",
               "BUSINESS_PARTNER_UPDATED",
               "BUSINESS_PARTNER_STATUS_UPDATED",
               "BUSINESS_PARTNER_PASSWORD_RESET",
               "BUSINESS_PARTNER_OFFICER_ASSIGNED",
               "BUSINESS_PARTNER_OFFICER_CREATED",
               "BUSINESS_PARTNER_OFFICER_UPDATED",
               "BUSINESS_PARTNER_OFFICER_STATUS_UPDATED",
               "BUSINESS_PARTNER_OFFICER_PASSWORD_RESET",
               "BUSINESS_PARTNER_APPLICATION_ASSIGNED",
               "BUSINESS_PARTNER_COMMISSION_RECOVERY_RECORDED",
               "BUSINESS_PARTNER_BONUS_RULE_CREATED",
               "BUSINESS_PARTNER_BONUS_RULE_UPDATED",
               "BUSINESS_PARTNER_BONUS_EVALUATED",
               "BUSINESS_PARTNER_BONUS_RULE_STATUS_UPDATED",
                "BUSINESS_PARTNER_CUSTOMER_CREATED",
               "ADMIN_PARTNER_ASSIGNMENT_CREATED",
               "ADMIN_PARTNER_ASSIGNMENT_REASSIGNED",
               "ADMIN_PARTNER_ASSIGNMENT_UNASSIGNED",
               "BUSINESS_PARTNER_VERIFICATION_REVIEWED",
               "BUSINESS_PARTNER_COMMISSION_CREATED",
               "BUSINESS_PARTNER_COMMISSION_REVERSED",
                "BUSINESS_PARTNER_COMMISSION_RULE_CREATED",
                "BUSINESS_PARTNER_COMMISSION_RULE_UPDATED",
                "BUSINESS_PARTNER_COMMISSION_RULE_STATUS_UPDATED",
                "BUSINESS_PARTNER_TARGET_CREATED",
           "ROLE_CREATED",
           "ROLE_UPDATED",
           "ROLE_DUPLICATED",
           "ROLE_STATUS_CHANGED",
           "ROLE_PERMISSIONS_CHANGED",
           "STAFF_ROLE_ASSIGNED",
           "STAFF_STATUS_UPDATED",
            "STAFF_UPDATED",
            "STAFF_PASSWORD_RESET",
            "EMAIL_CAMPAIGN_CREATED",
            "EMAIL_CAMPAIGN_UPDATED",
            "EMAIL_CAMPAIGN_SENT",
             "EMAIL_CAMPAIGN_TESTED",
            "EMAIL_CAMPAIGN_CANCELLED",
            "EMAIL_CAMPAIGN_DELETED",
             "BRANCH_CREATED",
             "BRANCH_UPDATED",
             "BRANCH_ACTIVATED",
             "BRANCH_MANAGER_ASSIGNED",
             "BRANCH_MEMBER_ASSIGNED",
             "BRANCH_TARGET_UPDATED",
             "BRANCH_APPROVAL_SUBMITTED",
             "BRANCH_APPROVAL_REVIEWED",
             "BRANCH_OPERATIONAL_REQUEST_CREATED",
            "PRIVACY_REQUEST_CREATED",
            "PRIVACY_REQUEST_UPDATED",
            "DATA_EXPORT_CREATED",
             "SECURITY_EVENT_UPDATED",
              "INTERSTATE_ROUTE_CREATED",
              "INTERSTATE_ROUTE_UPDATED",
              "INTERSTATE_STATUS_UPDATED",
              "INTERSTATE_PAYMENT",
              "INTERSTATE_TRIP_CREATED",
              "INTERSTATE_DRIVER_CREATED",
              "INTERSTATE_VEHICLE_CREATED",
              "INTERSTATE_DELIVERY_FALLBACK_CONFIRMED",
              "INTERSTATE_OFFICE_CREATED",
              "INTERSTATE_RIDER_ASSIGNED",
              "INTERSTATE_RIDER_REASSIGNED",
               "RIDER_WALLET_CREDITED",
               "RIDER_WALLET_DEBITED",
               "RIDER_WITHDRAWAL_TOGGLE_UPDATED",
               "RIDER_WITHDRAWAL_APPROVED",
               "RIDER_WITHDRAWAL_PROCESSING",
               "RIDER_WITHDRAWAL_PAID",
               "RIDER_WITHDRAWAL_REJECTED",
               "RIDER_WITHDRAWAL_FAILED",
               "RIDER_WITHDRAWAL_REVERSED",
            "SVP_CREATED",
            "SVP_UPDATED",
            "SVP_STATUS_UPDATED",
            "SVP_PASSWORD_RESET",
            "SVP_SESSIONS_REVOKED",
            "SVP_REPORT_CREATED",
            "SVP_REPORT_REVIEWED",
        ],
      },

      reason: {
        type: String,
        trim: true,
        required: true,
        maxlength: 500,
      },

      previousData: {
        type:
          mongoose.Schema.Types.Mixed,
        default: null,
      },

      newData: {
        type:
          mongoose.Schema.Types.Mixed,
        default: null,
      },

      metadata: {
        type:
          mongoose.Schema.Types.Mixed,
        default: null,
      },

      ipAddress: {
        type: String,
        trim: true,
        default: "",
      },

      userAgent: {
        type: String,
        trim: true,
        default: "",
      },

      requestMethod: {
        type: String,
        trim: true,
        uppercase: true,
        default: "",
      },

      requestPath: {
        type: String,
        trim: true,
        default: "",
      },

      status: {
        type: String,
        enum: [
          "SUCCESSFUL",
          "FAILED",
        ],
        default: "SUCCESSFUL",
        index: true,
      },

      failureReason: {
        type: String,
        trim: true,
        default: null,
      },
    },
    {
      timestamps: true,
    }
  );

adminAuditLogSchema.index({
  targetUserId: 1,
  createdAt: -1,
});

adminAuditLogSchema.index({
  actorId: 1,
  createdAt: -1,
});

adminAuditLogSchema.index({
  action: 1,
  createdAt: -1,
});

adminAuditLogSchema.index({
  createdAt: -1,
});

// Audit rows are evidence, not mutable operational records.
const denyAuditMutation = function () {
  throw new Error("Admin audit logs are immutable and cannot be modified or deleted.");
};
adminAuditLogSchema.pre("save", function () {
  if (!this.isNew) denyAuditMutation();
});
["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace",
  "deleteOne", "deleteMany", "findOneAndDelete", "bulkWrite"].forEach((operation) => {
  adminAuditLogSchema.pre(operation, { document: false, query: true }, denyAuditMutation);
});
adminAuditLogSchema.pre("deleteOne", { document: true, query: false }, denyAuditMutation);
adminAuditLogSchema.index(
  { "metadata.promotionKey": 1 },
  { unique: true, sparse: true, name: "uniq_promotion_idempotency_key" }
);
adminAuditLogSchema.index(
  { "metadata.hierarchyRequestId": 1 },
  { unique: true, sparse: true, name: "uniq_hierarchy_request_id" }
);

module.exports = mongoose.model(
  "AdminAuditLog",
  adminAuditLogSchema
);