const mongoose = require("mongoose");
const { randomUUID } = require("crypto");

const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Delivery = require("../models/delivery.model");
const { eligibleRiderFilter, riderSummary } = require("../services/riderEligibility.service");
const { isOffline, OFFLINE_ASSIGNMENT_MESSAGE } = require("../services/riderAvailability.service");
const {
  sendAssignmentAlertIfOnline,
  sendAssignmentCancellation,
  sendRiderDiagnosticAlert,
  firebaseDiagnosticStatus,
} = require("../services/riderDeliveryAlert.service");
const {
  getExecutiveDashboard,
   getDashboardTargets,
   updateDashboardTargets,
   getDashboardExport,
} = require("../services/adminDashboard.service");
const {
  reconcileReferralReward,
  enqueueReferralRewardEvent,
} = require("../services/referralReward.service");
const { withParentFence } = require("../services/hierarchyFence.service");

exports.getAdminExecutiveDashboard = getExecutiveDashboard;
exports.getAdminDashboardTargets = getDashboardTargets;
exports.updateAdminDashboardTargets = updateDashboardTargets;
exports.getAdminDashboardExport = getDashboardExport;

const DELIVERY_STATUSES = [
  "PENDING",
  "ASSIGNED",
  "ACCEPTED",
  "PICKED_UP",
  "IN_TRANSIT",
  "DELIVERED",
  "CANCELLED",
  "FAILED",
];
const PAYMENT_STATUSES = ["UNPAID", "PAID", "REFUNDED"];
const COMMISSION_TYPES = ["PERCENTAGE", "FIXED"];

const TRANSACTION_STATUS_FILTERS = Object.freeze({
  SUCCESS: ["SUCCESS", "SUCCESSFUL", "COMPLETED", "APPROVED"],
  SUCCESSFUL: ["SUCCESS", "SUCCESSFUL", "COMPLETED", "APPROVED"],
  COMPLETED: ["SUCCESS", "SUCCESSFUL", "COMPLETED", "APPROVED"],
  APPROVED: ["SUCCESS", "SUCCESSFUL", "COMPLETED", "APPROVED"],
  PENDING: ["PENDING", "PROCESSING"],
  PROCESSING: ["PENDING", "PROCESSING"],
  FAILED: ["FAILED", "CANCELLED", "REJECTED"],
  REVERSED: ["REVERSED", "REFUNDED"],
  REFUNDED: ["REVERSED", "REFUNDED"],
});

const DELIVERY_STATUS_FILTERS = Object.freeze({
  PENDING: ["PENDING", "CREATED", "AWAITING_ASSIGNMENT"],
  ASSIGNED: ["ASSIGNED", "RIDER_ASSIGNED"],
  ACCEPTED: ["ACCEPTED", "RIDER_ACCEPTED"],
  PICKED_UP: ["PICKED_UP", "PICKEDUP", "COLLECTED"],
  IN_TRANSIT: ["IN_TRANSIT", "INTRANSIT", "ON_THE_WAY"],
  DELIVERED: ["DELIVERED", "COMPLETED"],
  COMPLETED: ["DELIVERED", "COMPLETED"],
  CANCELLED: ["CANCELLED", "CANCELED"],
  CANCELED: ["CANCELLED", "CANCELED"],
  FAILED: ["FAILED", "DELIVERY_FAILED"],
  REFUNDED: ["REFUNDED"],
});

const toPositiveInteger = (
  value,
  fallback,
  maximum = 100
) => {
  const parsed = Number.parseInt(value, 10);

  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }

  return Math.min(parsed, maximum);
};

const toValidAmount = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0
    ? Number(parsed.toFixed(2))
    : null;
};

const escapeRegex = (value = "") => {
  return String(value).replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );
};

const normalizeDeliveryStatus = (value = "") => {
  return String(value)
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
};

const canonicalDeliveryStatus = (value = "") => {
  const normalized = normalizeDeliveryStatus(value);
  if (["CREATED", "AWAITING_ASSIGNMENT"].includes(normalized)) return "PENDING";
  if (normalized === "RIDER_ASSIGNED") return "ASSIGNED";
  if (normalized === "RIDER_ACCEPTED") return "ACCEPTED";
  if (["PICKEDUP", "COLLECTED"].includes(normalized)) return "PICKED_UP";
  if (["INTRANSIT", "ON_THE_WAY"].includes(normalized)) return "IN_TRANSIT";
  if (normalized === "COMPLETED") return "DELIVERED";
  if (normalized === "CANCELED") return "CANCELLED";
  if (normalized === "DELIVERY_FAILED") return "FAILED";
  return normalized;
};

const headOfficeAssignment = (req) => req.staffAccess?.isHeadOffice ||
  (req.staffAccess?.roleName === "OPERATIONS_MANAGER" &&
    req.staffAccess?.scope?.type === "GLOBAL" &&
    req.staffAccess?.permissions?.includes("operations.workspace.view")) ||
  ["HEAD_OFFICE", "HEAD_OFFICE_ADMIN", "ADMIN", "SUPER_ADMIN", "SERVICEPAY_SUPER_ADMIN"].includes(req.user?.role);
const deliveryBranchFilter = (req) => {
  if (
    req.staffAccess?.isHeadOffice ||
    req.staffAccess?.scope?.type === "GLOBAL"
  ) {
    return {};
  }
  const scope = req.staffAccess?.scope;
  if (scope?.type !== "BRANCH") return {};
  const branchId = req.branchScope?._id || scope.branchId;
  return branchId ? { branchId } : { _id: null };
};

const findAdminDeliveryForResponse = (req, deliveryId) =>
  Delivery.findOne({
    _id: deliveryId,
    ...deliveryBranchFilter(req),
  })
    .populate("customerId", "fullName name email phone role status")
    .populate("assignedRiderId", "riderId fullName name phone role status vehicleType plateNumber availabilityStatus")
    .lean();

exports.getAvailableRiders = async (req, res) => {
  try {
    const deliveryId = String(req.params.id || "").trim();
    if (!mongoose.isValidObjectId(deliveryId)) {
      return res.status(400).json({ success: false, message: "Invalid delivery ID." });
    }
    const delivery = await Delivery.findOne({
      _id: deliveryId,
      ...deliveryBranchFilter(req),
    }).lean();
    if (!delivery) {
      return res.status(404).json({ success: false, message: "Delivery was not found." });
    }
    const assignable = (Boolean(delivery.branchId) || headOfficeAssignment(req)) &&
      ((delivery.status === "PENDING" && !delivery.assignedRiderId) ||
       (delivery.status === "ASSIGNED" && delivery.assignedRiderId && !delivery.riderAcceptedAt));
    const riders = assignable
      ? await User.find({
          ...eligibleRiderFilter({ branchId: deliveryBranchFilter(req).branchId }),
          ...(delivery.assignedRiderId ? { _id: { $ne: delivery.assignedRiderId } } : {}),
        })
          .select("_id riderId fullName vehicleType plateNumber availabilityStatus riderVerificationStatus riderRating totalAssignedDeliveries totalCompletedDeliveries")
          .sort({ availabilityStatus: -1, riderRating: -1, _id: 1 })
          .limit(100)
          .lean()
      : [];
    return res.json({
      success: true,
      data: { delivery, riders: riders.map(riderSummary), count: riders.length, assignable },
      riders: riders.map(riderSummary),
      count: riders.length,
    });
  } catch (error) {
    console.error("Get available riders error:", error);
    return res.status(500).json({ success: false, message: "Failed to load available riders." });
  }
};

exports.assignRiderToDelivery = async (req, res) => {
  const deliveryId = String(req.params.id || "").trim();
  const riderId = String(req.body?.riderId || req.body?.assignedRiderId || "").trim();
  if (!mongoose.isValidObjectId(deliveryId) || !mongoose.isValidObjectId(riderId)) {
    return res.status(400).json({ success: false, message: "Select a valid delivery and rider." });
  }
  const scopedDelivery = await Delivery.findOne({
    _id: deliveryId,
    ...deliveryBranchFilter(req),
  }).select("branchId").lean();
  if (!scopedDelivery) {
    return res.status(404).json({ success: false, message: "Delivery was not found." });
  }
  if (!scopedDelivery.branchId && !headOfficeAssignment(req)) {
    return res.status(409).json({
      success: false,
      message: "A branch assignment is required before assigning a rider.",
    });
  }
  const session = await mongoose.startSession();
  let rider;
  let delivery;
  try {
    await session.withTransaction(async () => {
      rider = await User.findOne(eligibleRiderFilter({
        riderId, branchId: deliveryBranchFilter(req).branchId,
      })).session(session);
      if (!rider) {
        const error = new Error("The selected rider is not available.");
        error.statusCode = 409;
        throw error;
      }
      delivery = await Delivery.findOneAndUpdate(
        {
          _id: deliveryId,
          ...deliveryBranchFilter(req),
          status: "PENDING",
          $or: [{ assignedRiderId: null }, { assignedRiderId: { $exists: false } }],
        },
        {
          $set: {
            assignedRiderId: rider._id,
            riderName: rider.fullName || "",
            riderPhone: rider.phone || "",
            assignedBy: req.user?._id || null,
            assignedAt: new Date(),
            assignmentEventId: randomUUID(),
            riderAcceptedAt: null,
            riderRejectedAt: null,
            riderRejectionReason: "",
            status: "ASSIGNED",
            ...(req.body?.adminNote !== undefined
              ? { adminNote: String(req.body.adminNote).trim() }
              : {}),
          },
          $push: { assignmentHistory: {
            riderId: rider._id, previousRiderId: null,
            actorId: req.user._id, assignedAt: new Date(), action: "ASSIGNED",
          } },
        },
        { new: true, runValidators: true, session }
      );
      if (!delivery) {
        const existingDelivery = await Delivery.findOne({
          _id: deliveryId,
          ...deliveryBranchFilter(req),
        })
          .select("status assignedRiderId")
          .session(session)
          .lean();
        const error = new Error(
          existingDelivery?.assignedRiderId
            ? "This delivery already has a rider assigned."
            : "This delivery is no longer available for assignment."
        );
        error.statusCode = 409;
        throw error;
      }
      await User.updateOne(
        { _id: rider._id },
        { $inc: { totalAssignedDeliveries: 1 } },
        { session }
      );
    });
  } catch (error) {
    if (Number.isInteger(error.statusCode)) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error("Assign rider error:", error);
    return res.status(500).json({ success: false, message: "Failed to assign rider." });
  } finally {
    await session.endSession();
  }
  try {
    await sendAssignmentAlertIfOnline({ rider, delivery });
  } catch (error) {
    console.error("DELIVERY ASSIGNMENT ALERT ERROR:", error?.message || error);
  }
  const updatedDelivery = await Delivery.findOne({
    _id: delivery._id,
    ...deliveryBranchFilter(req),
  })
    .populate("customerId", "_id fullName name")
    .populate(
      "assignedRiderId",
      "_id riderId fullName vehicleType plateNumber availabilityStatus"
    )
    .lean();
  return res.json({
    success: true,
    message: `${rider.fullName} has been assigned successfully.`,
    data: {
      delivery: updatedDelivery,
      rider: {
        id: rider._id,
        riderId: rider.riderId || null,
        fullName: rider.fullName,
        phone: rider.phone,
        availabilityStatus: rider.availabilityStatus,
      },
    },
    delivery: updatedDelivery,
  });
};

exports.runRiderPushDiagnostic = async (req, res) => {
  try {
    const riderId = String(req.params.id || "").trim();
    if (!mongoose.Types.ObjectId.isValid(riderId)) {
      return res.status(400).json({ success: false, message: "Invalid Rider ID." });
    }
    const rider = await User.findOne({
      _id: riderId,
      role: "DELIVERY_RIDER",
      status: "ACTIVE",
      ...deliveryBranchFilter(req),
    }).select("_id riderId availabilityStatus riderVerificationStatus").lean();
    if (!rider) {
      return res.status(404).json({ success: false, message: "Active Delivery Rider was not found." });
    }
    const result = await sendRiderDiagnosticAlert({ rider });
    const firebase = firebaseDiagnosticStatus();
    const status = result.sent ? 200 : result.reason === "rider-offline" ? 409 : 503;
    return res.status(status).json({
      success: result.sent,
      message: result.sent
        ? "Rider push diagnostic was accepted by Firebase."
        : "Rider push diagnostic could not be sent.",
      // Deliberately expose operational counts and configuration state only.
      // Device tokens and Firebase credentials are never included here.
      diagnostic: {
        riderId: rider.riderId || String(rider._id),
        online: rider.availabilityStatus === "ONLINE",
        activeTokenCount: result.activeTokenCount || 0,
        providerAccepted: Boolean(result.providerAccepted),
        successes: result.successes || 0,
        failures: result.failures || 0,
        reason: result.reason || null,
        firebaseAvailable: firebase.available,
        firebaseProjectId: firebase.projectId,
        firebaseReason: firebase.reason,
      },
    });
  } catch (error) {
    console.error(`[PUSH] Rider diagnostic failed reason=${error?.code || error?.name || "unknown"}.`);
    return res.status(500).json({ success: false, message: "Unable to run the Rider push diagnostic." });
  }
};

exports.getAdminDashboard = async (req, res) => {
  try {
    const [
      totalUsers,
      activeUsers,
      suspendedUsers,
      blockedUsers,
      totalCustomers,
      totalAgents,
      totalStateManagers,
      totalZonalManagers,
      totalTransactions,
      successfulTransactions,
      pendingTransactions,
      failedTransactions,
      recentUsers,
      recentTransactions,
      transactionSummary,
      walletSummary,
    ] = await Promise.all([
      User.countDocuments(),

      User.countDocuments({
        status: "ACTIVE",
      }),

      User.countDocuments({
        status: "SUSPENDED",
      }),

      User.countDocuments({
        status: "BLOCKED",
      }),

      User.countDocuments({
        role: "CUSTOMER",
      }),

      User.countDocuments({
        role: "AGENT",
      }),

      User.countDocuments({
        role: "STATE_MANAGER",
      }),

      User.countDocuments({
        role: "ZONAL_MANAGER",
      }),

      Transaction.countDocuments(),

      Transaction.countDocuments({
        status: {
          $in: [
            "SUCCESS",
            "SUCCESSFUL",
            "COMPLETED",
            "APPROVED",
          ],
        },
      }),

      Transaction.countDocuments({
        status: {
          $in: [
            "PENDING",
            "PROCESSING",
          ],
        },
      }),

      Transaction.countDocuments({
        status: {
          $in: [
            "FAILED",
            "CANCELLED",
            "REJECTED",
          ],
        },
      }),

      User.find()
        .select(
          "fullName name email phone role status createdAt"
        )
        .sort({
          createdAt: -1,
        })
        .limit(5)
        .lean(),

      Transaction.find()
        .populate(
          "customerId",
          "fullName name email phone"
        )
        .sort({
          createdAt: -1,
        })
        .limit(5)
        .lean(),

      Transaction.aggregate([
        {
          $group: {
            _id: null,

            totalVolume: {
              $sum: {
                $convert: {
                  input: "$amount",
                  to: "double",
                  onError: 0,
                  onNull: 0,
                },
              },
            },

            totalProfit: {
              $sum: {
                $convert: {
                  input: {
                    $ifNull: [
                      "$servicepayProfit",
                      {
                        $ifNull: [
                          "$profit",
                          0,
                        ],
                      },
                    ],
                  },
                  to: "double",
                  onError: 0,
                  onNull: 0,
                },
              },
            },
          },
        },
      ]),

      User.aggregate([
        {
          $group: {
            _id: null,

            totalWalletBalance: {
              $sum: {
                $convert: {
                  input: "$walletBalance",
                  to: "double",
                  onError: 0,
                  onNull: 0,
                },
              },
            },
          },
        },
      ]),
    ]);

    const totalVolume =
      transactionSummary[0]?.totalVolume ?? 0;

    const servicepayProfit =
      transactionSummary[0]?.totalProfit ?? 0;

    const totalWalletBalance =
      walletSummary[0]?.totalWalletBalance ?? 0;

    return res.status(200).json({
      success: true,

      data: {
        users: {
          total: totalUsers,
          active: activeUsers,
          suspended: suspendedUsers,
          blocked: blockedUsers,
          customers: totalCustomers,
          agents: totalAgents,
          stateManagers: totalStateManagers,
          zonalManagers: totalZonalManagers,
        },

        kyc: {
          pending: 0,
        },

        wallets: {
          totalWalletBalance,
          totalBalance: totalWalletBalance,
        },

        transactions: {
          total: totalTransactions,
          totalVolume,
          totalValue: totalVolume,
          successful: successfulTransactions,
          pending: pendingTransactions,
          failed: failedTransactions,
          servicepayProfit,
        },

        servicepay: {
          totalProfit: servicepayProfit,
        },

        recentUsers,
        recentTransactions,
      },
    });
  } catch (error) {
    console.error(
      "Admin dashboard error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Failed to load admin dashboard.",
      error: error.message,
    });
  }
};

exports.getAdminTransactions = async (
  req,
  res
) => {
  try {
    const page = toPositiveInteger(
      req.query.page,
      1,
      100000
    );

    const limit = toPositiveInteger(
      req.query.limit,
      20,
      100
    );

    const skip = (page - 1) * limit;

    const search = String(
      req.query.search ?? ""
    ).trim();

    const status = normalizeDeliveryStatus(
      req.query.status ?? ""
    );

    const serviceType = String(
      req.query.serviceType ??
        req.query.service ??
        ""
    )
      .trim()
      .toUpperCase();

    const filter = {};

    if (status && status !== "ALL") {
      const acceptedStatuses = TRANSACTION_STATUS_FILTERS[status];
      if (acceptedStatuses) {
        filter.status = { $in: acceptedStatuses };
      }
    }

    if (
      serviceType &&
      serviceType !== "ALL"
    ) {
      filter.serviceType = serviceType;
    }

    if (search) {
      const safeSearch =
        escapeRegex(search);

      const searchRegex = new RegExp(
        safeSearch,
        "i"
      );

      const matchingUsers = await User.find({
        $or: [
          {
            fullName: searchRegex,
          },
          {
            name: searchRegex,
          },
          {
            phone: searchRegex,
          },
          {
            email: searchRegex,
          },
        ],
      })
        .select("_id")
        .limit(500)
        .lean();

      const userIds = matchingUsers.map(
        (user) => user._id
      );

      const searchConditions = [
        {
          reference: searchRegex,
        },
        {
          transactionReference:
            searchRegex,
        },
        {
          paymentReference:
            searchRegex,
        },
        {
          description: searchRegex,
        },
        {
          narration: searchRegex,
        },
        {
          phone: searchRegex,
        },
        {
          customerPhone: searchRegex,
        },
        {
          customerName: searchRegex,
        },
        {
          userName: searchRegex,
        },
      ];

      if (
        mongoose.Types.ObjectId.isValid(
          search
        )
      ) {
        searchConditions.push({
          _id: new mongoose.Types.ObjectId(
            search
          ),
        });
      }

      if (userIds.length > 0) {
        searchConditions.push(
          {
            customerId: {
              $in: userIds,
            },
          }
        );
      }

      filter.$or = searchConditions;
    }

    const [
      transactions,
      totalTransactions,
    ] = await Promise.all([
      Transaction.find(filter)
        .populate(
          "customerId",
          "fullName name email phone role status"
        )
        .sort({
          createdAt: -1,
        })
        .skip(skip)
        .limit(limit)
        .lean(),

      Transaction.countDocuments(filter),
    ]);

    const totalPages = Math.max(
      1,
      Math.ceil(
        totalTransactions / limit
      )
    );

    return res.status(200).json({
      success: true,
      message:
        "Transactions loaded successfully.",

      data: {
        transactions,

        pagination: {
          page,
          currentPage: page,
          limit,
          total: totalTransactions,
          totalItems: totalTransactions,
          totalPages,
          hasNextPage:
            page < totalPages,
          hasPreviousPage:
            page > 1,
        },

        total: totalTransactions,
        totalTransactions,
        currentPage: page,
        totalPages,
      },
    });
  } catch (error) {
    console.error(
      "Get admin transactions error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Failed to load admin transactions.",
      error: error.message,
    });
  }
};

exports.unassignRiderFromDelivery =
  async (
    req,
    res
  ) => {
    try {
      const deliveryId =
        String(
          req.params.id ??
            ""
        ).trim();

      if (
        !mongoose.Types
          .ObjectId.isValid(
            deliveryId
          )
      ) {
        return res
          .status(400)
          .json({
            success: false,
            message:
              "Invalid delivery ID.",
          });
      }

      const delivery =
        await Delivery.findOne({
          _id: deliveryId,
          ...deliveryBranchFilter(req),
        });

      if (!delivery) {
        return res
          .status(404)
          .json({
            success: false,
            message:
              "Delivery was not found.",
          });
      }

      if (
        [
          "PICKED_UP",
          "IN_TRANSIT",
          "DELIVERED",
        ].includes(
          delivery.status
        )
      ) {
        return res
          .status(400)
          .json({
            success: false,
            message:
              "The rider cannot be removed after pickup.",
          });
      }

      const previousRiderId =
        delivery
          .assignedRiderId
          ? String(
              delivery
                .assignedRiderId
            )
          : "";
      const previousAssignmentEventId = delivery.assignmentEventId;

      delivery.assignedRiderId =
        null;

      delivery.riderName =
        "";

      delivery.riderPhone =
        "";

      delivery.assignedBy =
        null;

      delivery.assignedAt =
        null;

      delivery.assignmentEventId =
        null;

      delivery.riderAcceptedAt =
        null;

      delivery.riderRejectedAt =
        null;

      delivery.riderRejectionReason =
        "";

      delivery.status =
        "PENDING";

      if (
        req.body.adminNote !==
        undefined
      ) {
        delivery.adminNote =
          String(
            req.body
              .adminNote ??
              ""
          ).trim();
      }

      await delivery.save();

      if (previousRiderId) {
        await User.updateOne(
          {
            _id:
              previousRiderId,

            totalAssignedDeliveries: {
              $gt: 0,
            },
          },
          {
            $inc: {
              totalAssignedDeliveries:
                -1,
            },
          }
        );
        if (previousAssignmentEventId) {
          try {
            await sendAssignmentCancellation({
              riderId: previousRiderId,
              delivery,
              assignmentEventId: previousAssignmentEventId,
            });
          } catch (error) {
            console.error(
              "DELIVERY CANCELLATION ALERT ERROR:",
              error?.message || "Unable to dispatch the rider cancellation."
            );
          }
        }
      }

      const updatedDelivery =
        await findAdminDeliveryForResponse(
          req,
          delivery._id
        );

      return res
        .status(200)
        .json({
          success: true,
          message:
            "Rider removed successfully.",

          data: {
            delivery:
              updatedDelivery,
          },

          delivery:
            updatedDelivery,
        });
    } catch (error) {
      console.error(
        "Unassign rider error:",
        error
      );

      return res
        .status(500)
        .json({
          success: false,
          message:
            "Failed to remove rider.",
          error:
            error.message,
        });
    }
  };

// Reassignment is a single transaction so acceptance cannot race an unassign/assign pair.
exports.reassignRiderToDelivery = async (req, res) => {
  const deliveryId = String(req.params.id || "").trim();
  const riderId = String(req.body.riderId || "").trim();
  if (!mongoose.isValidObjectId(deliveryId) || !mongoose.isValidObjectId(riderId)) {
    return res.status(400).json({ success: false, message: "A valid delivery and replacement rider are required." });
  }
  const session = await mongoose.startSession();
  let delivery;
  let rider;
  try {
    await session.withTransaction(async () => {
      const current = await Delivery.findOne({ _id: deliveryId, ...deliveryBranchFilter(req) })
        .select("branchId status assignedRiderId riderAcceptedAt").session(session).lean();
      if (!current) throw Object.assign(new Error("Delivery was not found."), { statusCode: 404 });
      if (!current.branchId && !headOfficeAssignment(req)) {
        throw Object.assign(
          new Error("A branch assignment is required before assigning a rider."),
          { statusCode: 409 }
        );
      }
      if (current.status !== "ASSIGNED" || !current.assignedRiderId || current.riderAcceptedAt) {
        throw Object.assign(new Error("Only an unaccepted assigned delivery can be reassigned."), { statusCode: 409 });
      }
      if (String(current.assignedRiderId) === riderId) {
        throw Object.assign(new Error("Select a different replacement rider."), { statusCode: 400 });
      }
      rider = await User.findOne(eligibleRiderFilter({
        riderId, branchId: deliveryBranchFilter(req).branchId,
      })).session(session);
      if (!rider) throw Object.assign(new Error("The selected rider is not eligible for this branch delivery."), { statusCode: 409 });
      delivery = await Delivery.findOneAndUpdate({
        _id: current._id,
        branchId: current.branchId,
        status: "ASSIGNED",
        assignedRiderId: current.assignedRiderId,
        riderAcceptedAt: null,
      }, { $set: {
        assignedRiderId: rider._id,
        riderName: rider.fullName || "",
        riderPhone: rider.phone || "",
        assignedBy: req.user?._id || null,
        assignedAt: new Date(),
        assignmentEventId: randomUUID(),
        riderRejectedAt: null,
        riderRejectionReason: "",
      }, $push: { assignmentHistory: {
        riderId: rider._id, previousRiderId: current.assignedRiderId,
        actorId: req.user._id, assignedAt: new Date(), action: "REASSIGNED",
      } } }, { new: true, session, runValidators: true });
      if (!delivery) throw Object.assign(new Error("Delivery assignment changed; reload and retry."), { statusCode: 409 });
      await User.updateOne(
        { _id: current.assignedRiderId, branchId: current.branchId, role: "DELIVERY_RIDER" },
        [{ $set: { totalAssignedDeliveries: { $max: [0, { $subtract: [{ $ifNull: ["$totalAssignedDeliveries", 0] }, 1] }] } } }],
        { session, updatePipeline: true }
      );
      await User.updateOne(
        { _id: rider._id, branchId: current.branchId, role: "DELIVERY_RIDER" },
        { $inc: { totalAssignedDeliveries: 1 } },
        { session }
      );
    });
    try { await sendAssignmentAlertIfOnline({ rider, delivery }); } catch (error) {
      console.error("DELIVERY REASSIGNMENT ALERT ERROR:", error?.message);
    }
    return res.status(200).json({ success: true, delivery });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message || "Unable to reassign delivery." });
  } finally {
    await session.endSession();
  }
};

exports.getAdminDeliveries = async (
  req,
  res
) => {
  try {
    const page = toPositiveInteger(
      req.query.page,
      1,
      100000
    );

    const limit = toPositiveInteger(
      req.query.limit,
      20,
      100
    );

    const skip = (page - 1) * limit;

    const search = String(
      req.query.search ?? ""
    ).trim();

    const status =
      normalizeDeliveryStatus(
        req.query.status ?? ""
      );

    const filter = { ...deliveryBranchFilter(req) };

    if (status && status !== "ALL") {
      const acceptedStatuses = DELIVERY_STATUS_FILTERS[status];
      if (acceptedStatuses) {
        filter.status = { $in: acceptedStatuses };
      }
    }

    if (search) {
      const safeSearch =
        escapeRegex(search);

      const searchRegex = new RegExp(
        safeSearch,
        "i"
      );

      const matchingUsers = await User.find({
        $or: [
          {
            fullName: searchRegex,
          },
          {
            name: searchRegex,
          },
          {
            email: searchRegex,
          },
          {
            phone: searchRegex,
          },
        ],
      })
        .select("_id")
        .limit(500)
        .lean();

      const userIds = matchingUsers.map(
        (user) => user._id
      );

      const searchConditions = [
        {
          trackingNumber: searchRegex,
        },
        {
          pickupAddress: searchRegex,
        },
        {
          deliveryAddress: searchRegex,
        },
        {
          senderName: searchRegex,
        },
        {
          senderPhone: searchRegex,
        },
        {
          receiverName: searchRegex,
        },
        {
          receiverPhone: searchRegex,
        },
        {
          packageName: searchRegex,
        },
        {
          packageDescription: searchRegex,
        },
        {
          riderName: searchRegex,
        },
        {
          riderPhone: searchRegex,
        },
      ];

      if (
        mongoose.Types.ObjectId.isValid(
          search
        )
      ) {
        searchConditions.push({
          _id: new mongoose.Types.ObjectId(
            search
          ),
        });
      }

      if (userIds.length > 0) {
        searchConditions.push({
          customerId: {
            $in: userIds,
          },
        });
      }

      filter.$or = searchConditions;
    }

    const [
      deliveries,
      filteredTotal,
      totalDeliveries,
      pendingDeliveries,
      assignedDeliveries,
      acceptedDeliveries,
      pickedUpDeliveries,
      inTransitDeliveries,
      deliveredDeliveries,
      cancelledDeliveries,
      failedDeliveries,
      revenueSummary,
    ] = await Promise.all([
      Delivery.find(filter)
        .populate(
          "customerId",
          "fullName name email phone role status"
        )
        .populate(
          "assignedRiderId",
          "fullName name email phone role status"
        )
        .sort({
          createdAt: -1,
        })
        .skip(skip)
        .limit(limit)
        .lean(),

      Delivery.countDocuments(filter),

      Delivery.countDocuments(),

      Delivery.countDocuments({
        status: "PENDING",
      }),

      Delivery.countDocuments({
        status: "ASSIGNED",
      }),

      Delivery.countDocuments({
        status: "ACCEPTED",
      }),

      Delivery.countDocuments({
        status: "PICKED_UP",
      }),

      Delivery.countDocuments({
        status: "IN_TRANSIT",
      }),

      Delivery.countDocuments({
        status: "DELIVERED",
      }),

      Delivery.countDocuments({
        status: "CANCELLED",
      }),

      Delivery.countDocuments({
        status: "FAILED",
      }),

      Delivery.aggregate([
        {
          $match: {
            status: "DELIVERED",
          },
        },
        {
          $group: {
            _id: null,

            totalRevenue: {
              $sum: {
                $convert: {
                  input: "$deliveryFee",
                  to: "double",
                  onError: 0,
                  onNull: 0,
                },
              },
            },
          },
        },
      ]),
    ]);

    const normalizedDeliveries = deliveries.map((delivery) => ({
      ...delivery,
      status: canonicalDeliveryStatus(delivery.status),
    }));

    const totalPages = Math.max(
      1,
      Math.ceil(
        filteredTotal / limit
      )
    );

    const totalRevenue =
      revenueSummary[0]?.totalRevenue ?? 0;

    return res.status(200).json({
      success: true,
      message:
        "Deliveries loaded successfully.",

      data: {
        deliveries: normalizedDeliveries,

        summary: {
          total: totalDeliveries,
          pending: pendingDeliveries,
          accepted: acceptedDeliveries,
          assigned: assignedDeliveries,
          pickedUp: pickedUpDeliveries,
          inTransit: inTransitDeliveries,
          delivered: deliveredDeliveries,
          cancelled: cancelledDeliveries,
          failed: failedDeliveries,
          totalRevenue,
        },

        pagination: {
          page,
          currentPage: page,
          limit,
          total: filteredTotal,
          totalItems: filteredTotal,
          totalPages,
          hasNextPage:
            page < totalPages,
          hasPreviousPage:
            page > 1,
        },

        total: filteredTotal,
        totalDeliveries: filteredTotal,
        currentPage: page,
        totalPages,
      },
    });
  } catch (error) {
    console.error(
      "Get admin deliveries error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Failed to load deliveries.",
      error: error.message,
    });
  }
};

exports.updateDeliveryStatus = async (
  req,
  res
) => {
  try {
    const deliveryId = String(
      req.params.id ?? ""
    ).trim();

    const status =
      normalizeDeliveryStatus(
        req.body.status
      );

    if (
      !mongoose.Types.ObjectId.isValid(
        deliveryId
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid delivery ID.",
      });
    }

    if (!status) {
      return res.status(400).json({
        success: false,
        message:
          "Delivery status is required.",
      });
    }

    if (
      !DELIVERY_STATUSES.includes(status)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid delivery status.",
        allowedStatuses:
          DELIVERY_STATUSES,
      });
    }

    const delivery = await Delivery.findOne({
      _id: deliveryId,
      ...deliveryBranchFilter(req),
    });

    if (!delivery) {
      return res.status(404).json({
        success: false,
        message:
          "Delivery was not found.",
      });
    }

    const previousStatus =
      delivery.status;

    delivery.status = status;

    if (
      req.body.adminNote !== undefined
    ) {
      delivery.adminNote = String(
        req.body.adminNote ?? ""
      ).trim();
    }

    if (
      req.body.riderName !== undefined
    ) {
      delivery.riderName = String(
        req.body.riderName ?? ""
      ).trim();
    }

    if (
      req.body.riderPhone !== undefined
    ) {
      delivery.riderPhone = String(
        req.body.riderPhone ?? ""
      ).trim();
    }

    if (
      req.body.assignedRiderId !==
        undefined
    ) {
      const riderId = String(
        req.body.assignedRiderId ?? ""
      ).trim();

      if (!riderId) {
        delivery.assignedRiderId = null;
      } else if (
        mongoose.Types.ObjectId.isValid(
          riderId
        )
      ) {
        const rider = await User.findById(
          riderId
        ).select(
          "_id fullName name phone role status availabilityStatus"
        );

        if (!rider) {
          return res.status(404).json({
            success: false,
            message:
              "Assigned rider was not found.",
          });
        }

        if (
          String(delivery.assignedRiderId || "") !== String(rider._id) &&
          isOffline(rider)
        ) {
          return res.status(409).json({
            success: false,
            message: OFFLINE_ASSIGNMENT_MESSAGE,
          });
        }

        delivery.assignedRiderId =
          rider._id;

        if (!delivery.riderName) {
          delivery.riderName =
            rider.fullName ||
            rider.name ||
            "";
        }

        if (!delivery.riderPhone) {
          delivery.riderPhone =
            rider.phone || "";
        }
      } else {
        return res.status(400).json({
          success: false,
          message:
            "Invalid rider ID.",
        });
      }
    }

    const now = new Date();

    if (status === "ACCEPTED") {
      delivery.acceptedAt =
        delivery.acceptedAt ?? now;
    }

    if (status === "PICKED_UP") {
      delivery.pickedUpAt =
        delivery.pickedUpAt ?? now;
    }

    if (status === "IN_TRANSIT") {
      delivery.inTransitAt =
        delivery.inTransitAt ?? now;
    }

    if (status === "DELIVERED") {
      delivery.deliveredAt =
        delivery.deliveredAt ?? now;
    }

    if (status === "CANCELLED") {
      delivery.cancelledAt =
        delivery.cancelledAt ?? now;
    }

    if (status === "FAILED") {
      delivery.failedAt =
        delivery.failedAt ?? now;
    }

    const sourceSession = await mongoose.startSession();
    try {
      await sourceSession.withTransaction(async () => {
        await delivery.save({ session: sourceSession });
        await enqueueReferralRewardEvent({
          referredCustomerId: delivery.customerId,
          sourceType: "DELIVERY",
          sourceId: delivery._id,
          reversal: require("../services/referralEvents.plugin").isReversal(delivery),
          session: sourceSession,
        });
      });
    } finally {
      await sourceSession.endSession();
    }

    await reconcileReferralReward({
      referredCustomerId: delivery.customerId,
      sourceType: "DELIVERY",
      sourceId: delivery._id,
    });

    const updatedDelivery =
      await Delivery.findOne({
        _id: delivery._id,
        ...deliveryBranchFilter(req),
      })
        .populate(
          "customerId",
          "fullName name email phone role status"
        )
        .populate(
          "assignedRiderId",
          "fullName name email phone role status"
        )
        .lean();

    return res.status(200).json({
      success: true,
      message:
        "Delivery status updated successfully.",

      data: {
        delivery: updatedDelivery,
        previousStatus,
        currentStatus: status,
      },
    });
  } catch (error) {
    console.error(
      "Update delivery status error:",
      error
    );

    if (
      error.name === "ValidationError"
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid delivery information.",
        error: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message:
        "Failed to update delivery status.",
      error: error.message,
    });
  }
};

exports.updateDeliveryPrice = async (req, res) => {
  let sourceSession;
  try {
    const deliveryId = String(req.params.id || "").trim();
    if (!mongoose.Types.ObjectId.isValid(deliveryId)) {
      return res.status(400).json({ success: false, message: "Invalid delivery ID." });
    }
    const deliveryFee = toValidAmount(
      req.body?.deliveryFee ?? req.body?.price ?? req.body?.amount
    );
    if (deliveryFee === null) {
      return res.status(400).json({ success: false, message: "Enter a valid delivery price." });
    }
    const hasPaymentStatus = Object.prototype.hasOwnProperty.call(
      req.body || {},
      "paymentStatus"
    );
    const requestedPaymentStatus = hasPaymentStatus
      ? String(req.body.paymentStatus).trim().toUpperCase()
      : null;
    if (hasPaymentStatus && !PAYMENT_STATUSES.includes(requestedPaymentStatus)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment status.",
        allowedPaymentStatuses: PAYMENT_STATUSES,
      });
    }
    let updatedDelivery = null;
    let previousDeliveryFee = 0;
    let calculation = null;
    let shouldReconcileReferralReward = false;
    const fail = (statusCode, code, message) => {
      throw Object.assign(new Error(message), { statusCode, code });
    };
    sourceSession = await mongoose.startSession();
    try {
      await sourceSession.withTransaction(async () => {
        updatedDelivery = null;
        previousDeliveryFee = 0;
        calculation = null;
        shouldReconcileReferralReward = false;
        const delivery = await Delivery.findOne({
          _id: deliveryId,
          ...deliveryBranchFilter(req),
        }).session(sourceSession);
        if (!delivery) {
          fail(404, "DELIVERY_NOT_FOUND", "Delivery was not found.");
        }
        if (hasPaymentStatus && requestedPaymentStatus !== delivery.paymentStatus) {
          fail(
            409,
            "DELIVERY_PAYMENT_STATUS_REQUIRES_LEDGER",
            "Delivery payment status can only change through an authoritative payment or refund reconciliation."
          );
        }
        const commissionType = String(
          req.body?.riderCommissionType ??
            req.body?.commissionType ??
            delivery.riderCommissionType ??
            "PERCENTAGE"
        ).trim().toUpperCase();
        const commissionValue = toValidAmount(
          req.body?.riderCommissionValue ??
            req.body?.commissionValue ??
            delivery.riderCommissionValue ??
            80
        );
        if (!COMMISSION_TYPES.includes(commissionType) || commissionValue === null ||
            (commissionType === "PERCENTAGE" && commissionValue > 100) ||
            (commissionType === "FIXED" && commissionValue > deliveryFee)) {
          fail(400, "INVALID_DELIVERY_COMMISSION", "Invalid Rider commission configuration.");
        }
        const hasExplicitPercentageValue =
          Object.prototype.hasOwnProperty.call(req.body || {}, "riderCommissionValue") ||
          Object.prototype.hasOwnProperty.call(req.body || {}, "commissionValue");
        const configuredPercentage = commissionType === "PERCENTAGE" &&
          (hasExplicitPercentageValue || delivery.riderCommissionPercentageConfigured === true);
        const percentageConfigurationChanged =
          Boolean(delivery.riderCommissionPercentageConfigured) !== configuredPercentage;
        const priceOrSplitChanged =
          Number(delivery.deliveryFee) !== deliveryFee ||
          delivery.riderCommissionType !== commissionType ||
          Number(delivery.riderCommissionValue) !== commissionValue ||
          percentageConfigurationChanged;
        if (delivery.paymentStatus === "PAID" && priceOrSplitChanged) {
          fail(
            400,
            "PAID_DELIVERY_PRICE_LOCKED",
            "The price or Rider split cannot be changed after a delivery has been paid."
          );
        }
        if (priceOrSplitChanged && delivery.paymentStatus !== "UNPAID") {
          fail(
            409,
            "DELIVERY_FEE_EDIT_CONFLICT",
            "The delivery fee can only be changed while the delivery remains unpaid."
          );
        }
        if (delivery.riderCommissionCredited && priceOrSplitChanged) {
          fail(
            400,
            "DELIVERY_COMMISSION_ALREADY_CREDITED",
            "The delivery price or commission cannot be changed after Rider commission has been credited."
          );
        }

        const unchangedDeliveryFee = delivery.deliveryFee;
        previousDeliveryFee = Number(unchangedDeliveryFee || 0);
        const update = {};
        if (priceOrSplitChanged || delivery.paymentStatus === "UNPAID") {
          delivery.deliveryFee = deliveryFee;
          delivery.riderCommissionType = commissionType;
          delivery.riderCommissionValue = commissionValue;
          delivery.riderCommissionPercentageConfigured = configuredPercentage;
          if (priceOrSplitChanged) delivery.pricingType = "CUSTOM";
          calculation = delivery.calculateCommission();
          update.deliveryFee = delivery.deliveryFee;
          update.riderCommissionType = delivery.riderCommissionType;
          update.riderCommissionValue = delivery.riderCommissionValue;
          update.riderCommissionPercentageConfigured =
            delivery.riderCommissionPercentageConfigured;
          update.riderCommissionAmount = calculation.riderCommissionAmount;
          update.servicepayProfit = calculation.servicepayProfit;
          update.commissionCalculatedAt = delivery.commissionCalculatedAt;
          if (!delivery.riderCommissionCredited) {
            update.riderCommissionStatus = "PENDING";
          }
          if (priceOrSplitChanged) update.pricingType = "CUSTOM";
          shouldReconcileReferralReward = true;
        }
        if (req.body?.adminNote !== undefined) {
          update.adminNote = String(req.body.adminNote ?? "").trim();
        }
        if (!Object.keys(update).length) {
          updatedDelivery = delivery;
          return;
        }

        const updated = await Delivery.findOneAndUpdate(
          {
            _id: delivery._id,
            ...deliveryBranchFilter(req),
            paymentStatus: priceOrSplitChanged ? "UNPAID" : delivery.paymentStatus,
            deliveryFee: unchangedDeliveryFee,
            status: delivery.status,
          },
          { $set: update },
          { new: true, runValidators: true, session: sourceSession }
        );
        if (!updated) {
          fail(
            409,
            "DELIVERY_FEE_EDIT_CONFLICT",
            "The delivery payment or fee changed while this edit was being saved. Refresh and try again."
          );
        }
        updatedDelivery = updated;
        if (shouldReconcileReferralReward) {
          await enqueueReferralRewardEvent({
            referredCustomerId: delivery.customerId,
            sourceType: "DELIVERY",
            sourceId: delivery._id,
            reversal: require("../services/referralEvents.plugin").isReversal(delivery),
            session: sourceSession,
          });
        }
      });
    } finally {
      await sourceSession.endSession();
    }
    if (shouldReconcileReferralReward) {
      await reconcileReferralReward({
        referredCustomerId: updatedDelivery.customerId,
        sourceType: "DELIVERY",
        sourceId: updatedDelivery._id,
      });
    }
    const responseDelivery = await findAdminDeliveryForResponse(req, updatedDelivery._id);
    const commission = {
      credited: false,
      amount: 0,
      servicepayProfit: calculation?.servicepayProfit ??
        Number(responseDelivery.servicepayProfit || 0),
      reason: "PRICE_EDIT_DOES_NOT_CREDIT_COMMISSION",
    };
    return res.json({
      success: true,
      message: "Delivery price and Rider commission updated successfully.",
      data: {
        delivery: responseDelivery,
        previousDeliveryFee,
        currentDeliveryFee: deliveryFee,
        riderCommissionAmount: calculation?.riderCommissionAmount ??
          Number(responseDelivery.riderCommissionAmount || 0),
        servicepayProfit: calculation?.servicepayProfit ??
          Number(responseDelivery.servicepayProfit || 0),
        commission,
      },
      delivery: responseDelivery,
    });
  } catch (error) {
    console.error("Update delivery price error:", error);
    const status = error?.statusCode ||
      (error?.name === "ValidationError" ? 400 :
        (error?.code === 112 || error?.code === 251 ||
          error?.hasErrorLabel?.("TransientTransactionError") ? 409 : 500));
    return res.status(status).json({
      success: false,
      ...(error?.code && typeof error.code === "string" ? { code: error.code } : {}),
      message: error?.message ||
        (error?.name === "ValidationError"
          ? "Invalid delivery price or commission information."
          : "Failed to update delivery price."),
    });
  }
};
const MANAGEMENT_ROLES = [
  "HEAD_OFFICE",
  "ZONAL_MANAGER",
  "STATE_MANAGER",
];

const CREATABLE_ROLE_BY_CREATOR = {
  HEAD_OFFICE: [
    "ZONAL_MANAGER",
    "STATE_MANAGER",
    "AGENT",
  ],

  ZONAL_MANAGER: [
    "STATE_MANAGER",
  ],

  STATE_MANAGER: [
    "AGENT",
  ],
};

const normalizeRole = (value = "") => {
  return String(value)
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
};

const normalizeAccountStatus = (
  value = "ACTIVE"
) => {
  return String(value)
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
};

const buildUserVisibilityFilter = (
  loggedInUser
) => {
  if (
    !loggedInUser ||
    loggedInUser.role === "HEAD_OFFICE"
  ) {
    return {};
  }

  if (
    loggedInUser.role === "ZONAL_MANAGER"
  ) {
    return {
      $or: [
        {
          _id: loggedInUser._id,
        },
        {
          zonalManagerId:
            loggedInUser._id,
        },
        {
          zone: loggedInUser.zone,
          role: {
            $in: [
              "STATE_MANAGER",
              "AGENT",
              "CUSTOMER",
            ],
          },
        },
      ],
    };
  }

  if (
    loggedInUser.role === "STATE_MANAGER"
  ) {
    return {
      $or: [
        {
          _id: loggedInUser._id,
        },
        {
          stateManagerId:
            loggedInUser._id,
        },
        {
          state: loggedInUser.state,
          role: {
            $in: [
              "AGENT",
              "CUSTOMER",
            ],
          },
        },
      ],
    };
  }

  return {
    _id: loggedInUser._id,
  };
};

const combineFilters = (
  baseFilter,
  extraFilter
) => {
  const baseHasValues =
    baseFilter &&
    Object.keys(baseFilter).length > 0;

  const extraHasValues =
    extraFilter &&
    Object.keys(extraFilter).length > 0;

  if (
    baseHasValues &&
    extraHasValues
  ) {
    return {
      $and: [
        baseFilter,
        extraFilter,
      ],
    };
  }

  if (baseHasValues) {
    return baseFilter;
  }

  return extraFilter || {};
};

/*
 * GET /api/admin/users
 *
 * HEAD_OFFICE:
 * Sees all users.
 *
 * ZONAL_MANAGER:
 * Sees users in the manager's zone.
 *
 * STATE_MANAGER:
 * Sees agents/customers in the manager's state.
 */
exports.getAdminUsers = async (
  req,
  res
) => {
  try {
    const page = toPositiveInteger(
      req.query.page,
      1,
      100000
    );

    const limit = toPositiveInteger(
      req.query.limit,
      20,
      100
    );

    const skip =
      (page - 1) * limit;

    const search = String(
      req.query.search || ""
    ).trim();

    const role = normalizeRole(
      req.query.role || ""
    );

    const status =
      normalizeAccountStatus(
        req.query.status || ""
      );

    const requestedFilter = {};

    if (
      role &&
      role !== "ALL"
    ) {
      requestedFilter.role = role;
    }

    if (
      status &&
      status !== "ALL"
    ) {
      requestedFilter.status =
        status;
    }

    if (search) {
      const searchRegex =
        new RegExp(
          escapeRegex(search),
          "i"
        );

      requestedFilter.$or = [
        {
          fullName:
            searchRegex,
        },
        {
          phone:
            searchRegex,
        },
        {
          email:
            searchRegex,
        },
        {
          state:
            searchRegex,
        },
        {
          lga:
            searchRegex,
        },
        {
          zone:
            searchRegex,
        },
      ];

      if (
        mongoose.Types.ObjectId.isValid(
          search
        )
      ) {
        requestedFilter.$or.push({
          _id:
            new mongoose.Types.ObjectId(
              search
            ),
        });
      }
    }

    const visibilityFilter =
      buildUserVisibilityFilter(
        req.user
      );

    const filter =
      combineFilters(
        visibilityFilter,
        requestedFilter
      );

    const [
      users,
      totalUsers,
    ] = await Promise.all([
      User.find(filter)
        .select("-password")
        .populate(
          "zonalManagerId",
          "fullName phone email role zone state"
        )
        .populate(
          "stateManagerId",
          "fullName phone email role zone state"
        )
        .populate(
          "agentId",
          "fullName phone email role zone state"
        )
        .sort({
          createdAt: -1,
        })
        .skip(skip)
        .limit(limit)
        .lean(),

      User.countDocuments(
        filter
      ),
    ]);

    const totalPages =
      Math.max(
        1,
        Math.ceil(
          totalUsers / limit
        )
      );

    return res.status(200).json({
      success: true,
      message:
        "Users loaded successfully.",

      data: {
        users,

        pagination: {
          page,
          currentPage: page,
          limit,
          total: totalUsers,
          totalItems:
            totalUsers,
          totalPages,
          hasNextPage:
            page < totalPages,
          hasPreviousPage:
            page > 1,
        },
      },
    });
  } catch (error) {
    console.error(
      "Get admin users error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Failed to load users.",
      error: error.message,
    });
  }
};

/*
 * POST /api/admin/users
 *
 * HEAD_OFFICE -> ZONAL_MANAGER,
 *                STATE_MANAGER,
 *                AGENT
 *
 * ZONAL_MANAGER -> STATE_MANAGER
 *
 * STATE_MANAGER -> AGENT
 */
exports.createAdminUser = async (
  req,
  res
) => {
  try {
    const creator =
      req.user;

    if (
      !creator ||
      !MANAGEMENT_ROLES.includes(
        creator.role
      )
    ) {
      return res.status(403).json({
        success: false,
        message:
          "You are not allowed to create managed accounts.",
      });
    }

    const fullName = String(
      req.body.fullName || ""
    ).trim();

    const phone = String(
      req.body.phone || ""
    )
      .trim()
      .replace(/\s+/g, "");

    const email = String(
      req.body.email || ""
    )
      .trim()
      .toLowerCase();

    const password = String(
      req.body.password || ""
    );

    const requestedRole =
      normalizeRole(
        req.body.role
      );

    const requestedStatus =
      normalizeAccountStatus(
        req.body.status ||
          "ACTIVE"
      );

    const allowedRoles =
      CREATABLE_ROLE_BY_CREATOR[
        creator.role
      ] || [];

    if (!fullName) {
      return res.status(400).json({
        success: false,
        message:
          "Full name is required.",
      });
    }

    if (!phone) {
      return res.status(400).json({
        success: false,
        message:
          "Phone number is required.",
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        message:
          "Password must contain at least 6 characters.",
      });
    }

    if (
      !allowedRoles.includes(
        requestedRole
      )
    ) {
      return res.status(403).json({
        success: false,
        message:
          `${creator.role.replaceAll(
            "_",
            " "
          )} cannot create ${requestedRole.replaceAll(
            "_",
            " "
          )}.`,
      });
    }

    if (
      ![
        "ACTIVE",
        "SUSPENDED",
        "BLOCKED",
      ].includes(
        requestedStatus
      )
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid account status.",
      });
    }

    const existingConditions = [
      {
        phone,
      },
    ];

    if (email) {
      existingConditions.push({
        email,
      });
    }

    const existingUser =
      await User.findOne({
        $or:
          existingConditions,
      }).lean();

    if (existingUser) {
      return res.status(409).json({
        success: false,
        message:
          "A user with this phone number or email already exists.",
      });
    }

    const userData = {
      fullName,
      phone,
      password,
      role:
        requestedRole,
      status:
        requestedStatus,
    };

    if (email) {
      userData.email = email;
    }

    /*
     * HEAD OFFICE assignments.
     */
    if (
      creator.role ===
      "HEAD_OFFICE"
    ) {
      if (
        requestedRole ===
        "ZONAL_MANAGER"
      ) {
        const zone = String(
          req.body.zone || ""
        ).trim();

        if (!zone) {
          return res.status(400).json({
            success: false,
            message:
              "Zone is required for a Zonal Manager.",
          });
        }

        userData.zone =
          zone;
      }

      if (
        requestedRole ===
        "STATE_MANAGER"
      ) {
        const zonalManagerId =
          String(
            req.body
              .zonalManagerId ||
              ""
          ).trim();

        const state = String(
          req.body.state || ""
        ).trim();

        if (
          !mongoose.Types
            .ObjectId
            .isValid(
              zonalManagerId
            )
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Select a valid Zonal Manager.",
          });
        }

        if (!state) {
          return res.status(400).json({
            success: false,
            message:
              "State is required.",
          });
        }

        const zonalManager =
          await User.findOne({
            _id:
              zonalManagerId,
            role:
              "ZONAL_MANAGER",
            status:
              "ACTIVE",
          });

        if (!zonalManager) {
          return res.status(404).json({
            success: false,
            message:
              "Zonal Manager was not found.",
          });
        }

        userData.zone =
          zonalManager.zone;

        userData.state =
          state;

        userData.zonalManagerId =
          zonalManager._id;
      }

      if (
        requestedRole ===
        "AGENT"
      ) {
        const stateManagerId =
          String(
            req.body
              .stateManagerId ||
              ""
          ).trim();

        const lga = String(
          req.body.lga || ""
        ).trim();

        if (
          !mongoose.Types
            .ObjectId
            .isValid(
              stateManagerId
            )
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Select a valid State Manager.",
          });
        }

        if (!lga) {
          return res.status(400).json({
            success: false,
            message:
              "LGA is required.",
          });
        }

        const stateManager =
          await User.findOne({
            _id:
              stateManagerId,
            role:
              "STATE_MANAGER",
            status:
              "ACTIVE",
          });

        if (!stateManager) {
          return res.status(404).json({
            success: false,
            message:
              "State Manager was not found.",
          });
        }

        userData.zone =
          stateManager.zone;

        userData.state =
          stateManager.state;

        userData.lga =
          lga;

        userData.zonalManagerId =
          stateManager
            .zonalManagerId ||
          null;

        userData.stateManagerId =
          stateManager._id;
      }
    }

    /*
     * Zonal Manager creates State Manager.
     * Zone and parent manager ID are enforced
     * by the backend.
     */
    if (
      creator.role ===
      "ZONAL_MANAGER"
    ) {
      const state = String(
        req.body.state || ""
      ).trim();

      if (!creator.zone) {
        return res.status(400).json({
          success: false,
          message:
            "Your Zonal Manager account does not have a zone assigned.",
        });
      }

      if (!state) {
        return res.status(400).json({
          success: false,
          message:
            "State is required.",
        });
      }

      userData.zone =
        creator.zone;

      userData.state =
        state;

      userData.zonalManagerId =
        creator._id;
    }

    /*
     * State Manager creates Agent.
     * Zone, state and parent IDs are enforced
     * by the backend.
     */
    if (
      creator.role ===
      "STATE_MANAGER"
    ) {
      const lga = String(
        req.body.lga || ""
      ).trim();

      if (
        !creator.zone ||
        !creator.state
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Your State Manager account does not have a valid zone and state.",
        });
      }

      if (!lga) {
        return res.status(400).json({
          success: false,
          message:
            "LGA is required.",
        });
      }

      userData.zone =
        creator.zone;

      userData.state =
        creator.state;

      userData.lga =
        lga;

      userData.zonalManagerId =
        creator
          .zonalManagerId ||
        null;

      userData.stateManagerId =
        creator._id;
    }

    let createdUser;
    let safeUser;
    const parentRole = requestedRole === "STATE_MANAGER"
      ? "ZONAL_MANAGER"
      : requestedRole === "AGENT"
        ? "STATE_MANAGER"
        : null;
    const parentId = requestedRole === "STATE_MANAGER"
      ? userData.zonalManagerId
      : requestedRole === "AGENT"
        ? userData.stateManagerId
        : null;
    if (parentId) {
      await withParentFence(parentId, parentRole, async (parent, lineage, session) => {
        userData.zone = lineage.zone;
        if (requestedRole === "STATE_MANAGER") {
          userData.zonalManagerId = parent._id;
          userData.stateManagerId = null;
          userData.agentId = null;
        } else {
          userData.state = lineage.state;
          userData.zonalManagerId = lineage.zonalManagerId;
          userData.stateManagerId = parent._id;
          userData.agentId = null;
        }
        [createdUser] = await User.create([userData], { session });
        safeUser = await User.findById(createdUser._id)
          .select("-password")
          .session(session)
          .lean();
      });
    } else {
      [createdUser] = await User.create([userData]);
      safeUser = await User.findById(createdUser._id)
        .select("-password")
        .lean();
    }

    return res.status(201).json({
      success: true,
      message:
        `${requestedRole.replaceAll(
          "_",
          " "
        )} created successfully.`,

      data: {
        user: safeUser,
      },
    });
  } catch (error) {
    if (error?.status) {
      return res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }
    console.error(
      "Create admin user error:",
      error
    );

    if (
      error?.code === 11000
    ) {
      return res.status(409).json({
        success: false,
        message:
          "A user with this phone number or email already exists.",
      });
    }

    if (
      error.name ===
      "ValidationError"
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid account information.",
        error:
          error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message:
        "Failed to create account.",
      error:
        error.message,
    });
  }
};

/*
 * PATCH /api/admin/users/:id/status
 */
exports.updateAdminUserStatus =
  async (req, res) => {
    try {
      const targetUserId =
        String(
          req.params.id || ""
        ).trim();

      const newStatus =
        normalizeAccountStatus(
          req.body.status
        );

      if (
        !mongoose.Types
          .ObjectId
          .isValid(
            targetUserId
          )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid user ID.",
        });
      }

      if (
        ![
          "ACTIVE",
          "SUSPENDED",
          "BLOCKED",
        ].includes(
          newStatus
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid user status.",
        });
      }

      if (
        String(req.user._id) ===
        targetUserId
      ) {
        return res.status(400).json({
          success: false,
          message:
            "You cannot change your own account status.",
        });
      }

      const targetUser =
        await User.findById(
          targetUserId
        );

      if (!targetUser) {
        return res.status(404).json({
          success: false,
          message:
            "User was not found.",
        });
      }

      let canManage = false;

      if (
        req.user.role ===
        "HEAD_OFFICE"
      ) {
        canManage = true;
      }

      if (
        req.user.role ===
          "ZONAL_MANAGER" &&
        String(
          targetUser
            .zonalManagerId
        ) ===
          String(req.user._id)
      ) {
        canManage = true;
      }

      if (
        req.user.role ===
          "STATE_MANAGER" &&
        String(
          targetUser
            .stateManagerId
        ) ===
          String(req.user._id)
      ) {
        canManage = true;
      }

      if (!canManage) {
        return res.status(403).json({
          success: false,
          message:
            "You are not allowed to manage this user.",
        });
      }

      targetUser.status =
        newStatus;

      await targetUser.save();

      const safeUser =
        await User.findById(
          targetUser._id
        )
          .select("-password")
          .lean();

      return res.status(200).json({
        success: true,
        message:
          "User status updated successfully.",

        data: {
          user: safeUser,
        },
      });
    } catch (error) {
      console.error(
        "Update admin user status error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Failed to update user status.",
        error:
          error.message,
      });
    }
  };