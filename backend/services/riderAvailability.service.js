const User = require("../models/user.model");

// A rider's OFFLINE choice must survive the delivery they are already doing:
// finishing, rejecting or cancelling a job only releases a BUSY rider.
const releaseBusyRider = (riderId, options) =>
  User.updateOne(
    { _id: riderId, availabilityStatus: "BUSY" },
    { $set: { availabilityStatus: "ONLINE" } },
    options
  );

// Accepting an already-assigned job must not switch an OFFLINE rider back on.
const occupyRider = (riderId, options) =>
  User.updateOne(
    { _id: riderId, availabilityStatus: "ONLINE" },
    { $set: { availabilityStatus: "BUSY" } },
    options
  );

const OFFLINE_ASSIGNMENT_MESSAGE =
  "This rider is offline. Ask the rider to go online, or choose another rider.";
const isOffline = (rider) =>
  String(rider?.availabilityStatus || "OFFLINE").toUpperCase() === "OFFLINE";

module.exports = { releaseBusyRider, occupyRider, isOffline, OFFLINE_ASSIGNMENT_MESSAGE };
