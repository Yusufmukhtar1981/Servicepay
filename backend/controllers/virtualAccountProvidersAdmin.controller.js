"use strict";

const {
  getProviderManagementOverview,
  updateVirtualAccountProviderConfig,
  runProviderHealthChecks,
} = require("../services/virtualAccountProviders");

exports.getVirtualAccountProviders = async (req, res) => {
  try {
    const overview = await getProviderManagementOverview();
    return res.status(200).json({
      success: true,
      data: overview,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Unable to load virtual account providers.",
    });
  }
};

exports.patchVirtualAccountProviders = async (req, res) => {
  try {
    const { providers, priorityOrder, reason } = req.body || {};
    if (providers === undefined && priorityOrder === undefined) {
      return res.status(400).json({
        success: false,
        message: "Provide providers and/or priorityOrder to update.",
      });
    }

    await updateVirtualAccountProviderConfig({
      actor: req.user,
      providers,
      priorityOrder,
      reason,
    });

    const overview = await getProviderManagementOverview();
    return res.status(200).json({
      success: true,
      message: "Virtual account provider configuration updated.",
      data: overview,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Unable to update virtual account provider configuration.",
    });
  }
};

exports.checkVirtualAccountProvidersHealth = async (req, res) => {
  try {
    const requested = Array.isArray(req.body?.providers) ? req.body.providers : undefined;
    const results = await runProviderHealthChecks({ providers: requested });
    const overview = await getProviderManagementOverview();
    return res.status(200).json({
      success: true,
      message: "Virtual account provider health check completed.",
      data: {
        ...overview,
        healthChecks: results,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Unable to run virtual account provider health check.",
    });
  }
};
