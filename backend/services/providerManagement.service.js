const ProviderManagementConfig = require("../models/providerManagementConfig.model");
const AppSettings = require("../models/appSettings.model");

const SERVICE_PROVIDERS = {
  AIRTIME: ["CLUBKONNECT", "TELECOM_ABODE"],
  DATA: ["CLUBKONNECT", "TELECOM_ABODE"],
  ELECTRICITY: ["NELLOBYTES", "TELECOM_ABODE"],
  CABLE: ["CLUBKONNECT", "TELECOM_ABODE"],
};

const DEFAULTS = {
  AIRTIME: {
    primaryProvider: "CLUBKONNECT",
    fallbackProvider: null,
    providerStates: [
      { provider: "CLUBKONNECT", enabled: true },
      { provider: "TELECOM_ABODE", enabled: false },
    ],
  },
  DATA: {
    primaryProvider: "CLUBKONNECT",
    fallbackProvider: null,
    providerStates: [
      { provider: "CLUBKONNECT", enabled: true },
      { provider: "TELECOM_ABODE", enabled: false },
    ],
  },
  ELECTRICITY: {
    primaryProvider: "NELLOBYTES",
    fallbackProvider: null,
    providerStates: [
      { provider: "NELLOBYTES", enabled: true },
      { provider: "TELECOM_ABODE", enabled: false },
    ],
  },
  CABLE: {
    primaryProvider: null,
    fallbackProvider: null,
    providerStates: [
      { provider: "CLUBKONNECT", enabled: false },
      { provider: "TELECOM_ABODE", enabled: false },
    ],
  },
};

const defaultServiceConfig = (service) => new ProviderManagementConfig({
  _id: service,
  service,
  ...DEFAULTS[service],
});

// Customer request guards and GET requests must never create operational state.
const getServiceConfig = async (service, session = null) => {
  if (["AIRTIME", "ELECTRICITY"].includes(service)) {
    let settingsQuery = AppSettings.findOne({ key: "GLOBAL_SETTINGS" })
      .select("billProviderManagement");
    if (session) settingsQuery = settingsQuery.session(session);
    const billing = (await settingsQuery)?.billProviderManagement?.[service];
    if (billing) return { service, ...billing };
  }
  if (service === "DATA") {
    let settingsQuery = AppSettings.findOne({ key: "GLOBAL_SETTINGS" })
      .select("dataProviderManagement");
    if (session) settingsQuery = settingsQuery.session(session);
    const data = (await settingsQuery)?.dataProviderManagement;
    if (data) return { service, ...data };
  }
  let query = ProviderManagementConfig.findOne({ service });
  if (session) query = query.session(session);
  return (await query) || defaultServiceConfig(service);
};

// First-time configuration is created only by an audited admin mutation,
// within that mutation's transaction.
const getOrCreateServiceConfigForMutation = async (service, session) => {
  if (["AIRTIME", "ELECTRICITY"].includes(service)) {
    const settings = await AppSettings.findOne({ key: "GLOBAL_SETTINGS" })
      .select("billProviderManagement").session(session);
    const billing = settings?.billProviderManagement?.[service];
    // This metadata read has no transaction session and creates no namespace.
    const exists = await ProviderManagementConfig.db.db.listCollections(
      { name: ProviderManagementConfig.collection.name }, { nameOnly: true },
    ).hasNext();
    if (billing || !exists) {
      const config = billing ? new ProviderManagementConfig({ _id: service, service, ...billing })
        : defaultServiceConfig(service);
      config.$locals.singletonStorage = true;
      return config;
    }
  }
  const existing = await ProviderManagementConfig.findOne({ service }).session(session);
  if (existing) return existing;
  const config = defaultServiceConfig(service);
  await config.save({ session });
  return config;
};

const hasLegacyElectricityCredentials = () => Boolean(
  process.env.NELLOBYTES_USERID && process.env.NELLOBYTES_APIKEY
);

const hasClubKonnectCredentials = () => Boolean(
  String(process.env.CLUBKONNECT_USER_ID || "").trim() &&
  String(process.env.CLUBKONNECT_API_KEY || "").trim()
);

const telecomAbodeServicesWithAdapter = new Set(["ELECTRICITY", "CABLE", "DATA"]);

const getProviderCapabilities = (service, provider) => {
  if (provider === "TELECOM_ABODE" && ["AIRTIME", "ELECTRICITY"].includes(service)) {
    const credentialsConfigured = Boolean(String(process.env.TELECOM_ABODE_API_KEY || "").trim());
    const airtime = service === "AIRTIME";
    const electricityLive = service === "ELECTRICITY" &&
      process.env.TELECOM_ABODE_ELECTRICITY_ACTIVATION === "LIVE";
    return { adapterImplemented: true, credentialsConfigured, catalogAvailable: true,
      purchaseSupported: airtime || electricityLive, routingControlSupported: true, querySupported: true,
      webhookSupported: false, webhookVerified: false, financialSafetyVerified: airtime || electricityLive,
      productionReady: (airtime || electricityLive) && credentialsConfigured,
      readinessReasons: [
        ...(!credentialsConfigured ? ["Telecom Abode credentials are not configured."] : []),
        ...(airtime || electricityLive ? ["Unconfirmed cost keeps accounting pending; no unverified profit or commission."]
          : ["Electricity activation requires distinguishable meter validation, provider minimum-amount confirmation and controlled live payment proof."]),
        "Callbacks never settle directly; authenticated status queries are required.",
      ] };
  }
  const telecomAbode = provider === "TELECOM_ABODE";
  const adapterImplemented = telecomAbode
    ? telecomAbodeServicesWithAdapter.has(service)
    : (provider === "CLUBKONNECT" && ["AIRTIME", "DATA"].includes(service)) ||
      (provider === "NELLOBYTES" && service === "ELECTRICITY");
  const credentialsConfigured = telecomAbode
    ? Boolean(String(process.env.TELECOM_ABODE_API_KEY || "").trim())
    : provider === "CLUBKONNECT"
      ? hasClubKonnectCredentials()
      : provider === "NELLOBYTES"
        ? hasLegacyElectricityCredentials()
        : false;

  // DATA catalogs are fetched from the selected provider before admission;
  // no plan list is served from an unverified local cache.
  const catalogAvailable = telecomAbode && service === "DATA";
  // DATA admission verifies the current ServicePay price; Telecom Abode
  // dispatch consumes a durable one-shot claim.
  const purchaseSupported = (!telecomAbode && adapterImplemented) ||
    (telecomAbode && service === "DATA");
  const routingControlSupported = service === "DATA" && purchaseSupported;
  // TA now documents GET /transaction/{id}, but complete, correlated DATA
  // delivery/failure evidence is not established for every response. An
  // available endpoint alone must not advertise verified settlement support.
  const querySupported = false;
  const webhookSupported = false;
  const webhookVerified = false;
  const financialSafetyVerified = telecomAbode && service === "DATA";
  const productionReady = telecomAbode && service === "DATA"
    ? adapterImplemented && credentialsConfigured && catalogAvailable &&
      purchaseSupported && financialSafetyVerified
    : adapterImplemented && credentialsConfigured && catalogAvailable &&
      purchaseSupported && querySupported && webhookSupported &&
      webhookVerified && financialSafetyVerified;

  const readinessReasons = [];
  if (!adapterImplemented) {
    readinessReasons.push(`No ${provider} adapter is implemented for ${service}.`);
  }
  if (!credentialsConfigured) {
    readinessReasons.push(`${provider} credentials are not configured.`);
  }
  if (!catalogAvailable) {
    readinessReasons.push("A verified, available service catalog is not established.");
  }
  if (!purchaseSupported) {
    readinessReasons.push(telecomAbode
      ? "Telecom Abode purchases are locked until customer pricing and provider recovery contracts are verified."
      : `No ${provider} purchase route is implemented for ${service}.`);
  }
  if (!querySupported) {
    readinessReasons.push(telecomAbode
      ? "Telecom Abode documents a transaction lookup, but complete correlated DATA settlement evidence is not verified."
      : "A verified transaction-query capability is not established.");
  }
  if (!webhookSupported) {
    readinessReasons.push(telecomAbode
      ? "Webhook updates are disabled because sender authentication is undocumented."
      : "A verified webhook processing capability is not established.");
  }
  if (!webhookVerified) {
    readinessReasons.push("Webhook sender verification is not established.");
  }
  if (!financialSafetyVerified) {
    readinessReasons.push("Provider-specific financial dispatch and settlement safety is not verified.");
  }

  return {
    adapterImplemented,
    credentialsConfigured,
    catalogAvailable,
    purchaseSupported,
    routingControlSupported,
    querySupported,
    webhookSupported,
    webhookVerified,
    financialSafetyVerified,
    productionReady,
    readinessReasons,
  };
};

const isAvailable = (service, provider) => {
  const capabilities = getProviderCapabilities(service, provider);
  // Availability is an existing route's operational eligibility, not the
  // stronger productionReady assessment for a newly introduced provider.
  return capabilities.adapterImplemented &&
    capabilities.credentialsConfigured &&
    capabilities.purchaseSupported;
};

const unavailableReason = (service, provider) => {
  const capabilities = getProviderCapabilities(service, provider);
  if (provider === "TELECOM_ABODE") {
    return capabilities.readinessReasons.join(" ");
  }
  if (service === "CABLE") {
    return "No cable purchase route or provider adapter is implemented; cable purchases are unavailable.";
  }
  if (service === "ELECTRICITY" && provider === "NELLOBYTES") {
    return hasLegacyElectricityCredentials()
      ? null
      : "NELLOBYTE credentials are not configured.";
  }
  if (["AIRTIME", "DATA"].includes(service) && provider === "CLUBKONNECT") {
    return hasClubKonnectCredentials()
      ? null
      : "ClubKonnect credentials are not configured.";
  }
  if (service === "AIRTIME" || service === "DATA") {
    return "ClubKonnect is the existing purchase route; Telecom Abode is unavailable.";
  }
  return "No cable purchase route or provider adapter is implemented.";
};

const serializeConfig = (config) => {
  const service = config.service;
  const providers = SERVICE_PROVIDERS[service].map((provider) => {
    const state = config.providerStates.find((item) => item.provider === provider);
    const capabilities = getProviderCapabilities(service, provider);
    const available = isAvailable(service, provider);
    return {
      provider,
      enabled: Boolean(state?.enabled),
      available,
      routingControlSupported: capabilities.routingControlSupported,
      productionReady: capabilities.productionReady,
      capabilities,
      readinessReasons: capabilities.readinessReasons,
      reason: available ? null : unavailableReason(service, provider),
    };
  });
  const enabledPrimary = providers.find((item) =>
    item.provider === config.primaryProvider && item.enabled && item.available
  );
  // Airtime remains on its legacy route; DATA consumes this primary selection.
  const currentProvider = enabledPrimary?.provider || null;
  return {
    service,
    primaryProvider: config.primaryProvider,
    fallbackProvider: config.fallbackProvider,
    fallbackSupported: false,
    routingControlSupported: Boolean(
      providers.find((item) => item.provider === config.primaryProvider)?.routingControlSupported,
    ),
    currentProvider,
    providers,
    updatedAt: config.updatedAt,
    ...(service === "AIRTIME" ? { airtimeMarkupBps: config.airtimeMarkupBps || 0 } : {}),
    ...(service === "ELECTRICITY" ? { electricityMarkupBps: config.electricityMarkupBps || 0 } : {}),
    ...(service === "ELECTRICITY" && config.primaryProvider === "TELECOM_ABODE"
      ? { catalogProvider: "TELECOM_ABODE",
          purchaseBlocked: process.env.TELECOM_ABODE_ELECTRICITY_ACTIVATION !== "LIVE",
          purchaseBlockReason: process.env.TELECOM_ABODE_ELECTRICITY_ACTIVATION === "LIVE"
            ? null : "ELECTRICITY_ACTIVATION_PENDING" } : {}),
    updatedBy: config.updatedBy ? String(config.updatedBy) : null,
  };
};

const readProviderManagementMatrix = async () => {
  const services = ["AIRTIME", "DATA", "ELECTRICITY", "CABLE"];
  // One fresh snapshot per request. Do not cache routing/enablement or change
  // the session-bound reads used to authorize actual financial operations.
  const [settings, legacy] = await Promise.all([
    AppSettings.findOne({ key: "GLOBAL_SETTINGS" })
      .select("billProviderManagement dataProviderManagement"),
    ProviderManagementConfig.find({ service: { $in: services } }),
  ]);
  const configs = services.map(service => {
    const embedded = service === "DATA" ? settings?.dataProviderManagement
      : ["AIRTIME", "ELECTRICITY"].includes(service)
        ? settings?.billProviderManagement?.[service] : null;
    return embedded ? { service, ...embedded }
      : legacy.find(row => row.service === service) || defaultServiceConfig(service);
  });
  return configs.map(serializeConfig);
};

const ensureProviderCanRouteElectricity = async () => {
  const config = await getServiceConfig("ELECTRICITY");
  const primary = config.providerStates.find((item) =>
    item.provider === config.primaryProvider
  );
  if (config.primaryProvider !== "NELLOBYTES" || !primary?.enabled ||
      !isAvailable("ELECTRICITY", "NELLOBYTES")) {
    const error = new Error("Electricity purchases are disabled or no supported provider is available.");
    error.statusCode = 503;
    error.code = "ELECTRICITY_PROVIDER_UNAVAILABLE";
    throw error;
  }
  return "NELLOBYTES";
};

module.exports = {
  DEFAULTS,
  SERVICE_PROVIDERS,
  getServiceConfig,
  getOrCreateServiceConfigForMutation,
  isAvailable,
  getProviderCapabilities,
  readProviderManagementMatrix,
  serializeConfig,
  ensureProviderCanRouteElectricity,
};