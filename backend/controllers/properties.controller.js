const propertiesService = require("../services/properties.service");
const propertyMedia = require("../services/propertyMedia.service");

function handleError(res, err, req = null) {
  const reqContext = req
    ? {
        method: req.method,
        path: req.originalUrl || req.path,
        userId: req.user?._id ? String(req.user._id) : null,
      }
    : {};

  if (err?.name === "ValidationError") {
    const details = Object.entries(err.errors || {}).map(([field, e]) => ({
      field,
      message: e?.message || `Invalid ${field}.`,
    }));
    const first = details[0];
    console.warn("PROPERTIES VALIDATION ERROR:", {
      ...reqContext,
      status: 400,
      code: "VALIDATION_ERROR",
      details,
    });
    return res.status(400).json({
      success: false,
      code: "VALIDATION_ERROR",
      message: first?.message || "Please check your submitted property information and try again.",
      details,
    });
  }
  if (err?.code === 11000) {
    console.warn("PROPERTIES DUPLICATE ERROR:", { ...reqContext, status: 409, code: "DUPLICATE_RECORD" });
    return res.status(409).json({
      success: false,
      code: "DUPLICATE_RECORD",
      message: "A matching profile or record already exists. Refresh your dashboard and try again.",
    });
  }
  if (err?.code === "STORAGE_NOT_PROVISIONED") {
    console.error("PROPERTIES STORAGE NOT PROVISIONED:", { ...reqContext, message: err.message });
    return res.status(503).json({
      success: false,
      code: "STORAGE_NOT_PROVISIONED",
      message: "Properties storage is being initialized. Please try again shortly.",
    });
  }
  if (err?.code === "LIMIT_FILE_SIZE") {
    console.warn("PROPERTIES FILE TOO LARGE:", { ...reqContext, status: 400 });
    return res.status(400).json({
      success: false,
      code: "FILE_TOO_LARGE",
      message: "Uploaded file is too large. Images must be 5 MB or smaller.",
    });
  }
  if (err?.http_code && err.http_code >= 400) {
    console.error("PROPERTIES CLOUDINARY ERROR:", {
      ...reqContext,
      httpCode: err.http_code,
      message: err.message,
    });
    return res.status(502).json({
      success: false,
      code: "UPLOAD_PROVIDER_ERROR",
      message: "Image upload failed at the storage provider. Please retry with a valid JPEG, PNG, or WEBP photo.",
    });
  }
  const status = err?.statusCode || 500;
  const code = err?.code || "PROPERTIES_ERROR";
  const details = Array.isArray(err?.details) && err.details.length > 0 ? err.details : undefined;
  if (status >= 500) {
    console.error("PROPERTIES API ERROR:", {
      ...reqContext,
      status,
      code: err?.code || "INTERNAL_ERROR",
      name: err?.name || "Error",
      message: err?.message || "Unknown error",
    });
  } else {
    console.warn("PROPERTIES API CLIENT ERROR:", {
      ...reqContext,
      status,
      code,
      message: err?.message || "Bad request",
      ...(details ? { details } : {}),
    });
  }
  return res.status(status).json({
    success: false,
    code,
    message:
      status >= 500
        ? "We could not save your property request due to a server error. Please try again."
        : err.message,
    ...(details ? { details } : {}),
  });
}

// ---------- Public & Customer Marketplace ----------

exports.searchProperties = async (req, res) => {
  try {
    const data = await propertiesService.searchPublicProperties(
      req.query,
      req.user?._id || null
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.getPricingPublic = async (_req, res) => {
  try {
    const data = await propertiesService.getPricingConfig();
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.getPropertyDetails = async (req, res) => {
  try {
    const data = await propertiesService.getPropertyDetails(
      req.params.id,
      req.user || null
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.toggleFavorite = async (req, res) => {
  try {
    const data = await propertiesService.toggleFavorite(req.user._id, req.params.id);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.listFavorites = async (req, res) => {
  try {
    const items = await propertiesService.listUserFavorites(req.user._id);
    return res.json({ success: true, data: { items } });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.submitInquiry = async (req, res) => {
  try {
    const data = await propertiesService.submitPropertyInquiry(
      req.user,
      req.params.id,
      req.body
    );
    return res.status(201).json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.replyToInquiry = async (req, res) => {
  try {
    const data = await propertiesService.replyToInquiry(
      req.user,
      req.params.inquiryId,
      req.body
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.reportProperty = async (req, res) => {
  try {
    const data = await propertiesService.reportPropertyListing(
      req.user,
      req.params.id,
      req.body
    );
    return res.status(201).json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

// ---------- Agent / Property Owner ----------

exports.registerOrUpdateAgent = async (req, res) => {
  try {
    const data = await propertiesService.registerOrUpdateAgentProfile(req.user, req.body);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.getAgentDashboard = async (req, res) => {
  try {
    const data = await propertiesService.getAgentDashboard(req.user._id);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.createListing = async (req, res) => {
  try {
    const data = await propertiesService.createPropertyListing(req.user, req.body);
    return res.status(201).json({ success: true, data });
  } catch (err) {
    return handleError(res, err, req);
  }
};

exports.updateListing = async (req, res) => {
  try {
    const data = await propertiesService.updateOwnPropertyListing(
      req.user,
      req.params.id,
      req.body
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err, req);
  }
};

exports.deleteListing = async (req, res) => {
  try {
    const data = await propertiesService.deleteOwnPropertyListing(req.user, req.params.id);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err, req);
  }
};

exports.uploadImage = async (req, res) => {
  try {
    const folderSuffix =
      req.body?.purpose === "profile"
        ? "profiles"
        : req.body?.purpose === "kyc"
        ? "kyc"
        : "listings";
    const data = await propertyMedia.uploadPropertyImage({
      file: req.file,
      userId: req.user._id,
      folderSuffix,
    });
    return res.status(201).json({ success: true, data });
  } catch (err) {
    return handleError(res, err, req);
  }
};

exports.uploadVideo = async (req, res) => {
  try {
    const data = await propertyMedia.uploadPropertyVideo({
      file: req.file,
      userId: req.user._id,
    });
    return res.status(201).json({ success: true, data });
  } catch (err) {
    return handleError(res, err, req);
  }
};

exports.payForListingService = async (req, res) => {
  try {
    const data = await propertiesService.payForPropertyService(req.user, req.body);
    return res.status(data.duplicate ? 200 : 201).json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

// ---------- Admin Properties Management ----------

exports.adminOverview = async (_req, res) => {
  try {
    const data = await propertiesService.getAdminOverviewAndAnalytics();
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminListProperties = async (req, res) => {
  try {
    const data = await propertiesService.listAdminProperties(req.query);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminModerateProperty = async (req, res) => {
  try {
    const action = req.params.action || req.body?.action;
    const data = await propertiesService.moderateProperty(
      req,
      req.params.id,
      action,
      req.body
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminDeleteProperty = async (req, res) => {
  try {
    const data = await propertiesService.adminDeleteProperty(
      req,
      req.params.id,
      req.body?.reason
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminListAgents = async (req, res) => {
  try {
    const data = await propertiesService.listAdminAgents(req.query);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminModerateAgent = async (req, res) => {
  try {
    const action = req.params.action || req.body?.action;
    const data = await propertiesService.moderateAgent(
      req,
      req.params.id,
      action,
      req.body
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminGetPricing = async (_req, res) => {
  try {
    const data = await propertiesService.getPricingConfig();
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminUpdatePricing = async (req, res) => {
  try {
    const data = await propertiesService.updatePricingConfig(req.body, req);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminPlansAndPayments = async (req, res) => {
  try {
    const data = await propertiesService.getAdminPlansAndPayments(req.query);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminProcessExpiry = async (_req, res) => {
  try {
    const data = await propertiesService.processExpiredPropertyBenefits();
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminListReports = async (req, res) => {
  try {
    const data = await propertiesService.listAdminReports(req.query);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminReviewReport = async (req, res) => {
  try {
    const data = await propertiesService.reviewAdminReport(
      req,
      req.params.id,
      req.body
    );
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.adminSendAnnouncement = async (req, res) => {
  try {
    const data = await propertiesService.sendAdminPropertiesAnnouncement(req, req.body);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
  }
};
