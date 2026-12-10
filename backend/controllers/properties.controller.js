const propertiesService = require("../services/properties.service");
const propertyMedia = require("../services/propertyMedia.service");

function handleError(res, err) {
  const status = err?.statusCode || 500;
  if (status >= 500) {
    console.error("PROPERTIES API ERROR:", err.message);
  }
  return res.status(status).json({
    success: false,
    code: err?.code || "PROPERTIES_ERROR",
    message: status >= 500 ? "Unable to complete property request." : err.message,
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
    return handleError(res, err);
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
    return handleError(res, err);
  }
};

exports.deleteListing = async (req, res) => {
  try {
    const data = await propertiesService.deleteOwnPropertyListing(req.user, req.params.id);
    return res.json({ success: true, data });
  } catch (err) {
    return handleError(res, err);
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
    return handleError(res, err);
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
    return handleError(res, err);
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
