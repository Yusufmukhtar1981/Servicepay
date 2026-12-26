const mongoose = require("mongoose");
const { releaseBusyRider, occupyRider } = require("../services/riderAvailability.service");
const { randomUUID } = require("crypto");

const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");

const {
  creditRiderCommissionIfEligible,
} = require(
  "../services/riderCommission.service"
);
const {
  reconcileReferralReward,
  enqueueReferralRewardEvent,
} = require("../services/referralReward.service");

const RIDER_DELIVERY_STATUSES = [
  "ASSIGNED",
  "ACCEPTED",
  "PICKED_UP",
  "IN_TRANSIT",
  "DELIVERED",
  "CANCELLED",
  "FAILED",
];

const normalizeStatus = (
  value = ""
) => {
  return String(value)
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
};

const isValidObjectId = (
  value
) => {
  return mongoose.Types.ObjectId.isValid(
    String(value ?? "")
  );
};

const getAuthenticatedRider = async (
  req
) => {
  const userId =
    req.user?._id ||
    req.user?.id ||
    req.userId;

  if (!userId) {
    return null;
  }

  return User.findById(userId);
};

const populateDelivery = (
  deliveryId
) => {
  return Delivery.findById(
    deliveryId
  )
    .populate(
      "customerId",
      [
        "fullName",
        "email",
        "phone",
        "role",
        "status",
        "state",
        "lga",
      ].join(" ")
    )
    .populate(
      "assignedRiderId",
      [
        "riderId",
        "fullName",
        "email",
        "phone",
        "role",
        "status",
        "vehicleType",
        "plateNumber",
        "riderState",
        "riderLga",
        "availabilityStatus",
        "riderVerificationStatus",
        "totalRiderEarnings",
        "pendingRiderSettlement",
        "settledRiderEarnings",
      ].join(" ")
    )
    .lean();
};

const validateRiderAccount = (
  rider,
  res
) => {
  if (!rider) {
    res.status(401).json({
      success: false,
      message:
        "Authentication is required.",
    });

    return false;
  }

  if (
    String(
      rider.role || ""
    ).toUpperCase() !==
    "DELIVERY_RIDER"
  ) {
    res.status(403).json({
      success: false,
      message:
        "Only Delivery Riders can access this resource.",
    });

    return false;
  }

  if (rider.status !== "ACTIVE") {
    res.status(403).json({
      success: false,
      message:
        "Your rider account is not active.",
    });

    return false;
  }

  return true;
};

/*
|--------------------------------------------------------------------------
| GET RIDER DELIVERIES
|--------------------------------------------------------------------------
|
| GET /api/rider/deliveries
|
*/

// Before acceptance only the area, category and fee are shown: never names,
// phone numbers or street addresses.
const openOrderPreview = (order) => {
  const pickupArea = [order.pickupLga, order.pickupState].filter(Boolean).join(", ");
  const destinationArea = [order.deliveryLga, order.deliveryState].filter(Boolean).join(", ");
  return {
    ...order, pickupArea, destinationArea, pickupAddress: pickupArea, deliveryAddress: destinationArea,
    packageName: order.packageCategory || "Parcel", availableToClaim: true,
  };
};

// Independent riders obey the Head Office marketplace switches.
const mayTakeOpenOrders = async (rider) => {
  if (rider.deliveryOfficeId || rider.riderType !== "INDEPENDENT_RIDER") return true;
  const settings = await require("../services/riderNetwork.settings").read();
  return settings.marketplaceEnabled && settings.independentRidersEnabled;
};

exports.getRiderDeliveries =
  async (req, res) => {
    try {
      const rider =
        await getAuthenticatedRider(
          req
        );

      if (
        !validateRiderAccount(
          rider,
          res
        )
      ) {
        return;
      }

      const requestedStatus =
        normalizeStatus(
          req.query.status ?? ""
        );
      const scope = String(req.query.scope || "assigned").trim().toLowerCase();

      const filter =
        scope === "created"
          ? { createdByRiderId: rider._id }
          : scope === "all"
          ? { $or: [{ assignedRiderId: rider._id }, { createdByRiderId: rider._id }] }
          : { assignedRiderId: rider._id };

      if (
        requestedStatus &&
        requestedStatus !== "ALL"
      ) {
        if (
          !RIDER_DELIVERY_STATUSES.includes(
            requestedStatus
          )
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Invalid delivery status.",
            allowedStatuses:
              RIDER_DELIVERY_STATUSES,
          });
        }

        filter.status =
          requestedStatus;
      }

      const [
        deliveries,
        availableDeliveries,
        totalAssigned,
        activeDeliveries,
        completedDeliveries,
        pendingAcceptance,
      ] = await Promise.all([
        Delivery.find(filter)
          .populate(
            "customerId",
            [
              "fullName",
              "email",
              "phone",
              "role",
              "status",
              "state",
              "lga",
            ].join(" ")
          )
          .sort({
            assignedAt: -1,
            createdAt: -1,
          })
          .lean(),

        rider.availabilityStatus === "ONLINE" &&
            rider.riderVerificationStatus === "VERIFIED" &&
            (rider.branchId || rider.riderState) &&
            (await mayTakeOpenOrders(rider))
          ? Delivery.find({
              ...(rider.branchId
                ? { branchId: rider.branchId }
                : {
                    branchId: null,
                    pickupState: String(rider.riderState).trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_"),
                  }),
              status: "PENDING",
              paymentStatus: "PAID",
              marketplaceClaim: null,
              $or: [
                { assignedRiderId: null },
                { assignedRiderId: { $exists: false } },
              ],
            })
              .select(
                "_id pickupState pickupLga deliveryState deliveryLga packageCategory packageWeight deliveryFee createdAt"
              )
              .sort({ createdAt: 1 })
              .limit(100)
              .lean()
          : Promise.resolve([]),

        Delivery.countDocuments({
          assignedRiderId:
            rider._id,
        }),

        Delivery.countDocuments({
          assignedRiderId:
            rider._id,

          status: {
            $in: [
              "ASSIGNED",
              "ACCEPTED",
              "PICKED_UP",
              "IN_TRANSIT",
            ],
          },
        }),

        Delivery.countDocuments({
          assignedRiderId:
            rider._id,

          status:
            "DELIVERED",
        }),

        Delivery.countDocuments({
          assignedRiderId:
            rider._id,

          status:
            "ASSIGNED",
        }),
      ]);

      return res.status(200).json({
        success: true,
        message:
          "Rider deliveries loaded successfully.",

        data: {
          deliveries,
          availableDeliveries: availableDeliveries.map(openOrderPreview),

          summary: {
            totalAssigned,
            active:
              activeDeliveries,
            completed:
              completedDeliveries,
            pendingAcceptance,
            availableToClaim: availableDeliveries.length,
          },
        },

        deliveries,
        availableDeliveries: availableDeliveries.map(openOrderPreview),
      });
    } catch (error) {
      console.error(
        "Get rider deliveries error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to load rider deliveries.",
        error:
          error.message,
      });
    }
  };

/*
|--------------------------------------------------------------------------
| GET ONE RIDER DELIVERY
|--------------------------------------------------------------------------
|
| GET /api/rider/deliveries/:id
|
*/

exports.getRiderDeliveryDetails =
  async (req, res) => {
    try {
      const rider =
        await getAuthenticatedRider(
          req
        );

      if (
        !validateRiderAccount(
          rider,
          res
        )
      ) {
        return;
      }

      const deliveryId = String(
        req.params.id ?? ""
      ).trim();

      if (
        !isValidObjectId(
          deliveryId
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid delivery ID.",
        });
      }

      let delivery =
        await Delivery.findOne({
          _id: deliveryId,

          assignedRiderId:
            rider._id,
        })
          .populate(
            "customerId",
            [
              "fullName",
              "email",
              "phone",
              "role",
              "status",
              "state",
              "lga",
            ].join(" ")
          )
          .populate(
            "assignedRiderId",
            [
              "riderId",
              "fullName",
              "email",
              "phone",
              "vehicleType",
              "plateNumber",
              "availabilityStatus",
              "riderVerificationStatus",
            ].join(" ")
          )
          .lean();

      if (!delivery) {
        return res.status(404).json({
          success: false,
          message:
            "This delivery was not found or is not assigned to you.",
        });
      }

      return res.status(200).json({
        success: true,
        message:
          "Delivery details loaded successfully.",

        data: {
          delivery,
        },

        delivery,
      });
    } catch (error) {
      console.error(
        "Get rider delivery details error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to load delivery details.",
        error:
          error.message,
      });
    }
  };

/*
|--------------------------------------------------------------------------
| ACCEPT DELIVERY JOB
|--------------------------------------------------------------------------
|
| PATCH /api/rider/deliveries/:id/accept
|
*/

exports.acceptRiderDelivery =
  async (req, res) => {
    try {
      const rider =
        await getAuthenticatedRider(
          req
        );

      if (
        !validateRiderAccount(
          rider,
          res
        )
      ) {
        return;
      }

      if (
        rider.riderVerificationStatus !==
        "VERIFIED"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Your rider account must be verified.",
        });
      }

      const deliveryId = String(
        req.params.id ?? ""
      ).trim();

      if (
        !isValidObjectId(
          deliveryId
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid delivery ID.",
        });
      }

      const session = await mongoose.startSession();
      let delivery = null;
      try {
        await session.withTransaction(async () => {
          const now = new Date();
          const assignedDelivery = await Delivery.findOneAndUpdate(
            {
              _id: deliveryId,
              assignedRiderId: rider._id,
              status: "ASSIGNED",
            },
            {
              $set: {
                status: "ACCEPTED",
                acceptedAt: now,
                riderAcceptedAt: now,
                riderRejectedAt: null,
                riderRejectionReason: "",
              },
            },
            { new: true, session }
          );

          if (assignedDelivery) {
            const updatedRider = await User.findOneAndUpdate(
              {
                _id: rider._id,
                role: "DELIVERY_RIDER",
                status: "ACTIVE",
              },
              { $inc: { totalAcceptedDeliveries: 1 } },
              { new: true, session }
            );
            if (!updatedRider) {
              throw Object.assign(
                new Error("The active Delivery Rider account was not found."),
                { statusCode: 409 }
              );
            }
            await occupyRider(rider._id, { session });
            delivery = assignedDelivery;
            return;
          }

          if (rider.availabilityStatus !== "ONLINE") {
            throw Object.assign(
              new Error("Go online before accepting an available delivery."),
              { statusCode: 409 }
            );
          }
          if (!(await mayTakeOpenOrders(rider))) {
            throw Object.assign(new Error("Open orders are not available to your rider account."), { statusCode: 403 });
          }
          if (!rider.branchId && !rider.riderState) {
            throw Object.assign(
              new Error("A verified rider state or branch is required to claim an available delivery."),
              { statusCode: 403 }
            );
          }

          const claimedDelivery = await Delivery.findOneAndUpdate(
            {
              _id: deliveryId,
              ...(rider.branchId
                ? { branchId: rider.branchId }
                : {
                    branchId: null,
                    pickupState: String(rider.riderState).trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_"),
                  }),
              status: "PENDING",
              paymentStatus: "PAID",
              marketplaceClaim: null,
              $or: [
                { assignedRiderId: null },
                { assignedRiderId: { $exists: false } },
              ],
            },
            {
              $set: {
                assignedRiderId: rider._id,
                riderName: rider.fullName || "",
                riderPhone: rider.phone || "",
                assignedBy: rider._id,
                assignedAt: now,
                assignmentEventId: randomUUID(),
                riderAcceptedAt: now,
                acceptedAt: now,
                riderRejectedAt: null,
                riderRejectionReason: "",
                status: "ACCEPTED",
              },
            },
            { new: true, runValidators: true, session }
          );
          if (!claimedDelivery) {
            throw Object.assign(
              new Error("This delivery is no longer available to accept."),
              { statusCode: 409 }
            );
          }

          const updatedRider = await User.findOneAndUpdate(
            {
              _id: rider._id,
              role: "DELIVERY_RIDER",
              status: "ACTIVE",
              riderVerificationStatus: "VERIFIED",
              availabilityStatus: "ONLINE",
            },
            {
              $set: { availabilityStatus: "BUSY" },
              $inc: {
                totalAssignedDeliveries: 1,
                totalAcceptedDeliveries: 1,
              },
            },
            { new: true, session }
          );
          if (!updatedRider) {
            throw Object.assign(
              new Error("The Delivery Rider is no longer available."),
              { statusCode: 409 }
            );
          }
          delivery = claimedDelivery;
        });
      } catch (error) {
        if (Number.isInteger(error.statusCode)) {
          return res.status(error.statusCode).json({
            success: false,
            message: error.message,
          });
        }
        if (
          error?.code === 112 ||
          error?.hasErrorLabel?.("TransientTransactionError")
        ) {
          return res.status(409).json({
            success: false,
            message: "This delivery was accepted by another request. Refresh the list.",
          });
        }
        throw error;
      } finally {
        await session.endSession();
      }

      const updatedDelivery =
        await populateDelivery(
          delivery._id
        );

      return res.status(200).json({
        success: true,
        message:
          "Delivery job accepted successfully.",

        data: {
          delivery:
            updatedDelivery,
        },

        delivery:
          updatedDelivery,
      });
    } catch (error) {
      console.error(
        "Accept rider delivery error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to accept delivery job.",
        error:
          error.message,
      });
    }
  };
  /*
|--------------------------------------------------------------------------
| REJECT DELIVERY JOB
|--------------------------------------------------------------------------
|
| PATCH /api/rider/deliveries/:id/reject
|
*/

exports.rejectRiderDelivery =
  async (req, res) => {
    try {
      const rider =
        await getAuthenticatedRider(
          req
        );

      if (
        !validateRiderAccount(
          rider,
          res
        )
      ) {
        return;
      }

      const deliveryId = String(
        req.params.id ?? ""
      ).trim();

      if (
        !isValidObjectId(
          deliveryId
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid delivery ID.",
        });
      }

      const reason = String(
        req.body.reason ??
          req.body.rejectionReason ??
          ""
      ).trim();

      const delivery =
        await Delivery.findOne({
          _id: deliveryId,

          assignedRiderId:
            rider._id,
        });

      if (!delivery) {
        return res.status(404).json({
          success: false,
          message:
            "This delivery was not found or is not assigned to you.",
        });
      }

      if (
        delivery.status !==
        "ASSIGNED"
      ) {
        return res.status(400).json({
          success: false,
          message:
            `This delivery cannot be rejected because its current status is ${delivery.status}.`,
        });
      }

      delivery.assignedRiderId =
        null;

      delivery.riderName = "";
      delivery.riderPhone = "";

      delivery.assignedBy =
        null;

      delivery.assignedAt =
        null;

      delivery.riderRejectedAt =
        new Date();

      delivery.riderRejectionReason =
        reason ||
        "Rejected by Delivery Rider.";

      delivery.riderAcceptedAt =
        null;

      delivery.acceptedAt =
        null;

      delivery.status =
        "PENDING";

      await delivery.save();

      if (
        Number(
          rider
            .totalAssignedDeliveries ||
            0
        ) > 0
      ) {
        rider.totalAssignedDeliveries =
          Number(
            rider
              .totalAssignedDeliveries ||
              0
          ) - 1;
      }

      rider.totalRejectedDeliveries =
        Number(
          rider
            .totalRejectedDeliveries ||
            0
        ) + 1;


      await rider.save();
      await releaseBusyRider(rider._id);

      const updatedDelivery =
        await populateDelivery(
          delivery._id
        );

      return res.status(200).json({
        success: true,
        message:
          "Delivery job rejected successfully.",

        data: {
          delivery:
            updatedDelivery,
        },

        delivery:
          updatedDelivery,
      });
    } catch (error) {
      console.error(
        "Reject rider delivery error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to reject delivery job.",
        error:
          error.message,
      });
    }
  };

/*
|--------------------------------------------------------------------------
| UPDATE RIDER DELIVERY STATUS
|--------------------------------------------------------------------------
|
| PATCH /api/rider/deliveries/:id/status
|
| ACCEPTED  -> PICKED_UP
| PICKED_UP -> IN_TRANSIT
| IN_TRANSIT -> DELIVERED
|
*/

exports.updateRiderDeliveryStatus =
  async (req, res) => {
    try {
      const rider =
        await getAuthenticatedRider(
          req
        );

      if (
        !validateRiderAccount(
          rider,
          res
        )
      ) {
        return;
      }

      const deliveryId = String(
        req.params.id ?? ""
      ).trim();

      if (
        !isValidObjectId(
          deliveryId
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid delivery ID.",
        });
      }

      const requestedStatus =
        normalizeStatus(
          req.body.status
        );

      const allowedStatuses = [
        "PICKED_UP",
        "IN_TRANSIT",
        "DELIVERED",
      ];

      if (
        !allowedStatuses.includes(
          requestedStatus
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Rider status must be PICKED_UP, IN_TRANSIT or DELIVERED.",
          allowedStatuses,
        });
      }

      let delivery =
        await Delivery.findOne({
          _id: deliveryId,

          assignedRiderId:
            rider._id,
        });

      if (!delivery) {
        return res.status(404).json({
          success: false,
          message:
            "This delivery was not found or is not assigned to you.",
        });
      }

      const allowedTransitions = {
        ACCEPTED:
          "PICKED_UP",

        PICKED_UP:
          "IN_TRANSIT",

        IN_TRANSIT:
          "DELIVERED",
      };

      const expectedNextStatus =
        allowedTransitions[
          delivery.status
        ];
      let isCompletionRetry =
        delivery.status === "DELIVERED" &&
        requestedStatus === "DELIVERED";

      if (
        !isCompletionRetry &&
        expectedNextStatus !== requestedStatus
      ) {
        return res.status(400).json({
          success: false,
          message:
            expectedNextStatus
              ? `The next allowed status is ${expectedNextStatus}.`
              : `This delivery cannot be updated from ${delivery.status}.`,
        });
      }

      const now =
        new Date();

      if (requestedStatus === "DELIVERED") {
        if (!isCompletionRetry) {
          const sourceSession = await mongoose.startSession();
          let completedDelivery = null;
          try {
            await sourceSession.withTransaction(async () => {
              completedDelivery = await Delivery.findOneAndUpdate(
                {
                  _id: delivery._id,
                  assignedRiderId: rider._id,
                  status: "IN_TRANSIT",
                },
                {
                  $set: {
                    status: "DELIVERED",
                    deliveredAt: now,
                  },
                },
                { new: true, runValidators: true, session: sourceSession }
              );
              if (completedDelivery) {
                if (completedDelivery.counter) await require("../models/branchAuditLog.model").create([{
                  branchId: completedDelivery.branchId, actorId: rider._id,
                  action: "BRANCH_DELIVERY_DELIVERED", reason: "Assigned Rider completed the existing Delivery workflow.",
                  metadata: { orderId: completedDelivery._id, status: "DELIVERED" },
                }], { session: sourceSession });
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

          if (completedDelivery) {
            delivery = completedDelivery;
          } else {
            const latestDelivery = await Delivery.findOne({
              _id: delivery._id,
              assignedRiderId: rider._id,
            });
            if (latestDelivery?.status !== "DELIVERED") {
              return res.status(409).json({
                success: false,
                message:
                  "This delivery was updated by another request. Refresh the delivery status.",
              });
            }
            delivery = latestDelivery;
            isCompletionRetry = true;
          }
        }
      } else {
        delivery.status = requestedStatus;
        if (requestedStatus === "PICKED_UP") {
          delivery.pickedUpAt = now;
        }
        if (requestedStatus === "IN_TRANSIT") {
          delivery.inTransitAt = now;
        }
        const sourceSession = await mongoose.startSession();
        try {
          await sourceSession.withTransaction(async () => {
            await delivery.save({ session: sourceSession });
            if (delivery.counter) await require("../models/branchAuditLog.model").create([{
              branchId: delivery.branchId, actorId: rider._id,
              action: "BRANCH_DELIVERY_STATUS_CHANGED", reason: "Assigned Rider updated the existing Delivery workflow.",
              metadata: { orderId: delivery._id, status: requestedStatus },
            }], { session: sourceSession });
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
      }

      let commissionResult = {
        credited: false,
        amount: 0,
        servicepayProfit: 0,
        reason: "",
      };

      if (
        requestedStatus ===
        "DELIVERED"
      ) {

        if (!isCompletionRetry) {
          rider.totalCompletedDeliveries =
            Number(rider.totalCompletedDeliveries || 0) + 1;
        }
        await rider.save();
        await releaseBusyRider(rider._id);

        commissionResult =
          await creditRiderCommissionIfEligible(
            {
              deliveryId:
                delivery._id,

              riderId:
                rider._id,
            }
          );

        try {
          await reconcileReferralReward({
            referredCustomerId: delivery.customerId,
            sourceType: "DELIVERY",
            sourceId: delivery._id,
          });
        } catch (error) {
          console.error("DELIVERY_REFERRAL_REWARD_ERROR:", error.message);
        }
      }

      const updatedDelivery =
        await populateDelivery(
          delivery._id
        );

      let message =
        `Delivery status updated to ${requestedStatus}.`;

      if (
        requestedStatus ===
          "DELIVERED" &&
        commissionResult.credited
      ) {
        message =
          `Delivery completed. ₦${Number(
            commissionResult.amount
          ).toFixed(
            2
          )} has been added to your pending settlement.`;
      } else if (
        requestedStatus ===
          "DELIVERED" &&
        commissionResult.reason ===
          "PAYMENT_NOT_CONFIRMED"
      ) {
        message =
          "Delivery completed successfully. Your commission will be credited automatically after payment is confirmed.";
      } else if (
        requestedStatus ===
          "DELIVERED" &&
        commissionResult.reason ===
          "DELIVERY_FEE_NOT_SET"
      ) {
        message =
          "Delivery completed successfully. Your commission is pending because the delivery fee has not been set.";
      }

      return res.status(200).json({
        success: true,
        message,

        data: {
          delivery:
            updatedDelivery,

          commission: {
            credited:
              commissionResult
                .credited,

            amount:
              commissionResult
                .amount,

            servicepayProfit:
              commissionResult
                .servicepayProfit,

            reason:
              commissionResult
                .reason,
          },
        },

        delivery:
          updatedDelivery,
      });
    } catch (error) {
      console.error(
        "Update rider delivery status error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to update delivery status.",
        error:
          error.message,
      });
    }
  };