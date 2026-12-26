const mongoose = require("mongoose");

/*
|--------------------------------------------------------------------------
| SERVICE AVAILABILITY
|--------------------------------------------------------------------------
|
| Tsoffin fields masu “Enabled” an bar su domin existing controller
| da customer app su ci gaba da aiki.
|
| Sabbin services kuma suna nan domin complete Admin Settings.
|
*/

const servicesSchema =
  new mongoose.Schema(
    {
      /*
       * Legacy fields.
       */
      airtimeEnabled: {
        type: Boolean,
        default: true,
      },

      dataEnabled: {
        type: Boolean,
        default: true,
      },

      electricityEnabled: {
        type: Boolean,
        default: true,
      },

      ninVerificationEnabled: {
        type: Boolean,
        default: true,
      },

      /*
       * Complete service availability.
       */
      kekeNapep: {
        type: Boolean,
        default: true,
      },

      amana: {
        type: Boolean,
        default: true,
      },

      airtime: {
        type: Boolean,
        default: true,
      },

      data: {
        type: Boolean,
        default: true,
      },

      electricity: {
        type: Boolean,
        default: true,
      },

      cableTv: {
        type: Boolean,
        default: true,
      },

      examPin: {
        type: Boolean,
        default: true,
      },

      ninVerification: {
        type: Boolean,
        default: true,
      },

      bvnVerification: {
        type: Boolean,
        default: false,
      },

      delivery: {
        type: Boolean,
        default: true,
      },

      walletFunding: {
        type: Boolean,
        default: true,
      },

      servicepayTransfer: {
        type: Boolean,
        default: true,
      },

      bankTransfer: {
        type: Boolean,
        default: false,
      },

      flightBooking: {
        type: Boolean,
        default: false,
      },

      notifications: {
        type: Boolean,
        default: true,
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| ELECTRICITY SETTINGS
|--------------------------------------------------------------------------
|
| Waɗannan tsoffin fields ɗin ake amfani da su yanzu.
|
*/

const electricitySettingsSchema =
  new mongoose.Schema(
    {
      minimumAmount: {
        type: Number,
        default: 1000,
        min: 0,
      },

      maximumAmount: {
        type: Number,
        default: 200000,
        min: 1,
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| PLATFORM SETTINGS
|--------------------------------------------------------------------------
|
| platform.maintenanceMode tsohon controller ne yake amfani da shi.
|
*/

const platformSettingsSchema =
  new mongoose.Schema(
    {
      maintenanceMode: {
        type: Boolean,
        default: false,
      },

      maintenanceTitle: {
        type: String,
        trim: true,
        default:
          "ServicePay Maintenance",
      },

      maintenanceMessage: {
        type: String,
        trim: true,
        default:
          "ServicePay is temporarily unavailable while we perform an important update. Please try again shortly.",
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| KYC SETTINGS
|--------------------------------------------------------------------------
*/

const kycSettingsSchema =
  new mongoose.Schema(
    {
      requiredForRegistration: {
        type: Boolean,
        default: false,
      },

      requiredAfterRegistration: {
        type: Boolean,
        default: true,
      },

      requiredForWalletFunding: {
        type: Boolean,
        default: true,
      },

      requiredForServicepayTransfer: {
        type: Boolean,
        default: true,
      },

      requiredForBankTransfer: {
        type: Boolean,
        default: true,
      },

      requiredForHighValueTransactions: {
        type: Boolean,
        default: true,
      },

      acceptedIdentityType: {
        type: String,
        enum: [
          "NIN",
          "BVN",
          "NIN_OR_BVN",
          "NIN_AND_BVN",
        ],
        default: "NIN_OR_BVN",
      },

      unverifiedCustomerCanUseBasicServices: {
        type: Boolean,
        default: true,
      },

      unverifiedCustomerDailyLimit: {
        type: Number,
        default: 5000,
        min: 0,
      },

      highValueTransactionThreshold: {
        type: Number,
        default: 50000,
        min: 0,
      },

      minimumAge: {
        type: Number,
        default: 18,
        min: 0,
        max: 100,
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| REGISTRATION SETTINGS
|--------------------------------------------------------------------------
*/

const registrationSettingsSchema =
  new mongoose.Schema(
    {
      registrationEnabled: {
        type: Boolean,
        default: true,
      },

      requireEmail: {
        type: Boolean,
        default: false,
      },

      requirePhoneVerification: {
        type: Boolean,
        default: false,
      },

      requireEmailVerification: {
        type: Boolean,
        default: false,
      },

      requireNinOrBvnAfterRegistration: {
        type: Boolean,
        default: true,
      },

      allowReferralCode: {
        type: Boolean,
        default: true,
      },

      defaultCustomerStatus: {
        type: String,
        enum: [
          "ACTIVE",
          "SUSPENDED",
          "BLOCKED",
        ],
        default: "ACTIVE",
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| TRANSACTION LIMITS
|--------------------------------------------------------------------------
*/

const transactionLimitsSchema =
  new mongoose.Schema(
    {
      minimumWalletFunding: {
        type: Number,
        default: 100,
        min: 0,
      },

      maximumWalletFunding: {
        type: Number,
        default: 500000,
        min: 0,
      },

      minimumServicepayTransfer: {
        type: Number,
        default: 100,
        min: 0,
      },

      maximumServicepayTransfer: {
        type: Number,
        default: 500000,
        min: 0,
      },

      dailyServicepayTransferLimit: {
        type: Number,
        default: 1000000,
        min: 0,
      },

      minimumBankTransfer: {
        type: Number,
        default: 100,
        min: 0,
      },

      maximumBankTransfer: {
        type: Number,
        default: 50000,
        min: 0,
      },

      dailyBankTransferLimit: {
        type: Number,
        default: 200000,
        min: 0,
      },

      minimumAirtimePurchase: {
        type: Number,
        default: 50,
        min: 0,
      },

      maximumAirtimePurchase: {
        type: Number,
        default: 50000,
        min: 0,
      },

      maximumDataPurchase: {
        type: Number,
        default: 100000,
        min: 0,
      },

      maximumElectricityPayment: {
        type: Number,
        default: 200000,
        min: 0,
      },

      maximumCableTvPayment: {
        type: Number,
        default: 200000,
        min: 0,
      },

      dailyCustomerTransactionLimit: {
        type: Number,
        default: 1000000,
        min: 0,
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| SUPPORT SETTINGS
|--------------------------------------------------------------------------
|
| support.phone da support.email an bar su domin tsohon controller.
|
*/

const supportSettingsSchema =
  new mongoose.Schema(
    {
      aiSupportEnabled: { type: Boolean, default: true },
      humanEscalationEnabled: { type: Boolean, default: true },
      smartSupportEnabled: { type: Boolean, default: false },
      smartSupportRetentionDays: { type: Number, default: 30, min: 1, max: 90 },
      smartSupportDailyBudgetUsd: { type: Number, default: 0, min: 0, max: 1000 },
      smartSupportEnglishVoiceEnabled: { type: Boolean, default: false },
      smartSupportKnowledgeRevision: { type: Number, default: 0 },
      smartSupportKnowledge: {
        type: [{
          id: { type: String, maxlength: 80, required: true },
          title: { type: String, maxlength: 160, required: true },
          body: { type: String, maxlength: 2000, required: true },
          language: { type: String, enum: ["en", "ha"], required: true },
          approved: { type: Boolean, default: false },
        }],
        default: [],
      },
      /*
       * Legacy fields.
       */
      phone: {
        type: String,
        trim: true,
        default: "08000000000",
      },

      email: {
        type: String,
        trim: true,
        lowercase: true,
        default:
          "support@servicepay.ng",
      },

      /*
       * Complete fields.
       */
      supportPhone: {
        type: String,
        trim: true,
        default: "08000000000",
      },

      supportEmail: {
        type: String,
        trim: true,
        lowercase: true,
        default:
          "support@servicepay.ng",
      },

      whatsappNumber: {
        type: String,
        trim: true,
        default: "",
      },

      officeAddress: {
        type: String,
        trim: true,
        default: "",
      },

      websiteUrl: {
        type: String,
        trim: true,
        default:
          "https://servicepay.ng",
      },

      privacyPolicyUrl: {
        type: String,
        trim: true,
        default: "",
      },

      termsAndConditionsUrl: {
        type: String,
        trim: true,
        default: "",
      },

      supportAvailableFrom: {
        type: String,
        trim: true,
        default: "08:00",
      },

      supportAvailableTo: {
        type: String,
        trim: true,
        default: "18:00",
      },

      supportDays: {
        type: [String],
        default: [
          "MONDAY",
          "TUESDAY",
          "WEDNESDAY",
          "THURSDAY",
          "FRIDAY",
          "SATURDAY",
        ],
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| APP VERSION SETTINGS
|--------------------------------------------------------------------------
*/

const appVersionSettingsSchema =
  new mongoose.Schema(
    {
      notificationActive: { type: Boolean, default: false },
      latestVersionCode: { type: Number, default: 0, min: 0 },
      minimumVersionCode: { type: Number, default: 0, min: 0 },
      releaseTitle: { type: String, trim: true, default: "" },
      releaseNotes: { type: String, trim: true, default: "" },
      managementHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },
      minimumSupportedVersion: {
        type: String,
        trim: true,
        default: "1.0.0",
      },

      latestVersion: {
        type: String,
        trim: true,
        default: "1.0.0",
      },

      forceUpdate: {
        type: Boolean,
        default: false,
      },

      updateMessage: {
        type: String,
        trim: true,
        default:
          "A new version of ServicePay is available. Please update your app.",
      },

      androidUpdateUrl: {
        type: String,
        trim: true,
        default: "",
      },

      iosUpdateUrl: {
        type: String,
        trim: true,
        default: "",
      },
    },
    {
      _id: false,
    }
  );

/*
|--------------------------------------------------------------------------
| FINTECH CONTROL SETTINGS
|--------------------------------------------------------------------------
|
| The admin control centre and request middleware share this one persisted
| contract.  Service availability remains in `services` so legacy
| controllers continue to use the same source of truth.
|
*/
const fintechControlSettingsSchema =
  new mongoose.Schema(
    {
      maintenance: {
        enabled: { type: Boolean, default: false },
        customerAppEnabled: { type: Boolean, default: true },
        apiEnabled: { type: Boolean, default: true },
        message: {
          type: String,
          trim: true,
          maxlength: 500,
          default:
            "ServicePay is temporarily undergoing maintenance. Please try again shortly.",
        },
        scheduledStartAt: { type: Date, default: null },
        scheduledEndAt: { type: Date, default: null },
      },
      serviceLimits: {
        tier1Daily: { type: Number, min: 0, default: 0 },
        tier1PerTransaction: { type: Number, min: 0, default: 0 },
        tier2Daily: { type: Number, min: 0, default: 0 },
        tier2PerTransaction: { type: Number, min: 0, default: 0 },
        tier3Daily: { type: Number, min: 0, default: 0 },
        tier3PerTransaction: { type: Number, min: 0, default: 0 },
        servicepayTransfer: { type: Number, min: 0, default: 0 },
        bankTransfer: { type: Number, min: 0, default: 0 },
        walletFunding: { type: Number, min: 0, default: 0 },
        withdrawal: { type: Number, min: 0, default: 0 },
      },
      transactionFees: {
        servicepayTransfer: { type: Number, min: 0, default: 0 },
        bankTransfer: { type: Number, min: 0, default: 0 },
        walletFunding: { type: Number, min: 0, default: 0 },
        withdrawal: { type: Number, min: 0, default: 0 },
        merchantPayment: { type: Number, min: 0, default: 0 },
        airtime: { type: Number, min: 0, default: 0 },
        data: { type: Number, min: 0, default: 0 },
      },
      legalPolicies: {
        privacyPolicyUrl: { type: String, trim: true, maxlength: 1000, default: "" },
        termsAndConditionsUrl: { type: String, trim: true, maxlength: 1000, default: "" },
        amlPolicyUrl: { type: String, trim: true, maxlength: 1000, default: "" },
        complaintsPolicyUrl: { type: String, trim: true, maxlength: 1000, default: "" },
        dataProtectionPolicyUrl: { type: String, trim: true, maxlength: 1000, default: "" },
      },
      featureToggles: {
        type: Map,
        of: Boolean,
        default: () => ({}),
      },
      featureRegistry: {
        type: Map,
        of: new mongoose.Schema({
          enabled: { type: Boolean, default: true },
          visible: { type: Boolean, default: true },
          maintenanceMode: { type: Boolean, default: false },
          maintenanceTitle: { type: String, trim: true, maxlength: 200, default: "" },
          maintenanceMessage: { type: String, trim: true, maxlength: 1000, default: "" },
          expectedReturnAt: { type: Date, default: null },
          scope: { type: String, enum: ["GLOBAL"], default: "GLOBAL" },
          scheduledEnabledAt: { type: Date, default: null },
          scheduledDisabledAt: { type: Date, default: null },
          minimumAppVersion: { type: String, trim: true, default: "" },
          updatedAt: { type: Date, default: null },
          updatedBy: { type: String, trim: true, default: "" },
        }, { _id: false }),
        default: () => ({}),
      },
    },
    { _id: false }
  );

const riderWithdrawalControlSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: true },
    minimumWithdrawal: { type: Number, default: 1000, min: 0 },
    maximumWithdrawal: { type: Number, default: 500000, min: 0 },
    withdrawalFee: { type: Number, default: 0, min: 0 },
    updatedAt: { type: Date, default: Date.now },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedByName: { type: String, trim: true, default: "" },
  },
  { _id: false }
);

const commissionRoleControlsSchema = new mongoose.Schema(
  {
    AGGREGATOR: { type: Boolean, default: false },
    STATE_MANAGER: { type: Boolean, default: false },
    ZONAL_MANAGER: { type: Boolean, default: false },
    DELIVERY_RIDER: { type: Boolean, default: true },
    KEKE_RIDER: { type: Boolean, default: true },
    updatedAt: { type: Date, default: Date.now },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedByName: { type: String, trim: true, default: "" },
  },
  { _id: false }
);

/*
|--------------------------------------------------------------------------
| MAIN APPLICATION SETTINGS
|--------------------------------------------------------------------------
*/

const appSettingsSchema =
  new mongoose.Schema(
    {
      /*
       * Keep GLOBAL_SETTINGS so current
       * controller and database continue working.
       */
      key: {
        type: String,
        default: "GLOBAL_SETTINGS",
        unique: true,
        trim: true,
        uppercase: true,
        required: true,
      },

      // Absent on legacy settings. Activation is explicit; never backfill rewards.
      referralProgramme: {
        type: new mongoose.Schema({
          version: { type: Number, enum: [2], required: true },
          enabled: { type: Boolean, required: true },
          activatedAt: { type: Date, default: null, immutable: true },
          registrationBonus: { type: Number, required: true, min: 0, max: 1000000 },
          transactionCommission: { type: Number, required: true, min: 0, max: 1000000 },
          eligibleServices: { type: [String], required: true },
          revision: { type: Number, required: true, min: 1 },
          updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        }, { _id: false }),
        default: undefined,
      },

      deliveryPricing: {
        type: new mongoose.Schema({
          price: { type: Number, required: true, min: 0.01, max: 10000000 },
          version: { type: Number, required: true, min: 0, default: 0 },
          updatedAt: { type: Date, required: true },
          updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        }, { _id: false }),
        default: undefined,
      },
      deliveryPriceAdmissionVersion: { type: Number, default: 0, select: false },
      // Negotiated fee limits, independent riders, marketplace and surcharges.
      riderNetwork: { type: mongoose.Schema.Types.Mixed, default: undefined },

      // DATA provider routing lives in the existing settings singleton so a
      // new collection is not required on collection-limited Atlas clusters.
      // Independent bill-service settings reuse this existing singleton when
      // Atlas has no capacity for a new provider-management collection.
      billProviderManagement: { type: mongoose.Schema.Types.Mixed, default: undefined },
      customerLeaderboard: { type: mongoose.Schema.Types.Mixed, default: undefined },
      // Optional reporting thresholds. No startup write/backfill is required.
      customerIntelligence: { type: mongoose.Schema.Types.Mixed, default: undefined },
      dataProviderManagement: {
        type: mongoose.Schema.Types.Mixed,
        default: undefined,
      },
      vtugateDataConfig: {
        type: mongoose.Schema.Types.Mixed,
        default: undefined,
      },
      vtugateDataCatalog: {
        type: mongoose.Schema.Types.Mixed,
        default: undefined,
      },
      virtualAccountProviderManagement: {
        type: mongoose.Schema.Types.Mixed,
        default: undefined,
      },

      applicationName: {
        type: String,
        trim: true,
        default: "ServicePay",
      },

      applicationSlogan: {
        type: String,
        trim: true,
        default:
          "One Platform, Many Solutions.",
      },

      currency: {
        type: String,
        trim: true,
        uppercase: true,
        default: "NGN",
      },

      currencySymbol: {
        type: String,
        trim: true,
        default: "₦",
      },

      services: {
        type: servicesSchema,
        default: () => ({}),
      },

      electricity: {
        type: electricitySettingsSchema,
        default: () => ({}),
      },

      platform: {
        type: platformSettingsSchema,
        default: () => ({}),
      },

      kyc: {
        type: kycSettingsSchema,
        default: () => ({}),
      },

      registration: {
        type: registrationSettingsSchema,
        default: () => ({}),
      },

      transactionLimits: {
        type: transactionLimitsSchema,
        default: () => ({}),
      },

      support: {
        type: supportSettingsSchema,
        default: () => ({}),
      },

      appVersion: {
        type: appVersionSettingsSchema,
        default: () => ({}),
      },

      fintechControl: {
        type: fintechControlSettingsSchema,
        default: () => ({}),
      },

      riderWithdrawalControl: {
        type: riderWithdrawalControlSchema,
        default: () => ({}),
      },

      commissionRoleControls: {
        type: commissionRoleControlsSchema,
        default: () => ({}),
      },

      updatedBy: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        default: null,
      },

      lastUpdatedBy: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        default: null,
      },

      lastUpdatedByName: {
        type: String,
        trim: true,
        default: "",
      },

      lastUpdateReason: {
        type: String,
        trim: true,
        default: "",
        maxlength: 500,
      },
    },
    {
      timestamps: true,
    }
  );

/*
|--------------------------------------------------------------------------
| SYNCHRONIZE LEGACY AND NEW FIELDS
|--------------------------------------------------------------------------
|
| Wannan yana tabbatar da cewa tsohon controller da sabon Admin Settings
| suna ganin values iri ɗaya.
|
*/

appSettingsSchema.pre(
  "save",
  function () {
    if (this.services) {
      if (
        this.isModified(
          "services.airtimeEnabled"
        )
      ) {
        this.services.airtime =
          this.services.airtimeEnabled;
      } else if (
        this.isModified(
          "services.airtime"
        )
      ) {
        this.services.airtimeEnabled =
          this.services.airtime;
      }

      if (
        this.isModified(
          "services.dataEnabled"
        )
      ) {
        this.services.data =
          this.services.dataEnabled;
      } else if (
        this.isModified(
          "services.data"
        )
      ) {
        this.services.dataEnabled =
          this.services.data;
      }

      if (
        this.isModified(
          "services.electricityEnabled"
        )
      ) {
        this.services.electricity =
          this.services
            .electricityEnabled;
      } else if (
        this.isModified(
          "services.electricity"
        )
      ) {
        this.services
          .electricityEnabled =
          this.services.electricity;
      }

      if (
        this.isModified(
          "services.ninVerificationEnabled"
        )
      ) {
        this.services.ninVerification =
          this.services
            .ninVerificationEnabled;
      } else if (
        this.isModified(
          "services.ninVerification"
        )
      ) {
        this.services
          .ninVerificationEnabled =
          this.services.ninVerification;
      }
    }

    if (this.support) {
      if (
        this.isModified(
          "support.phone"
        )
      ) {
        this.support.supportPhone =
          this.support.phone;
      } else if (
        this.isModified(
          "support.supportPhone"
        )
      ) {
        this.support.phone =
          this.support.supportPhone;
      }

      if (
        this.isModified(
          "support.email"
        )
      ) {
        this.support.supportEmail =
          this.support.email;
      } else if (
        this.isModified(
          "support.supportEmail"
        )
      ) {
        this.support.email =
          this.support.supportEmail;
      }
    }
  }
);

/*
|--------------------------------------------------------------------------
| GET OR CREATE GLOBAL SETTINGS
|--------------------------------------------------------------------------
*/

appSettingsSchema.statics
  .getGlobalSettings =
  async function (options = {}) {
    let query = this.findOne({
        key: "GLOBAL_SETTINGS",
      });
    if (options.session) query = query.session(options.session);
    let settings = await query;

    if (!settings) {
      const document = {
          key: "GLOBAL_SETTINGS",
      };
      if (options.session) {
        const created = await this.create([document], { session: options.session });
        settings = created[0];
      } else {
        settings = await this.create(document);
      }
    }

    return settings;
  };

module.exports = mongoose.model(
  "AppSettings",
  appSettingsSchema
);