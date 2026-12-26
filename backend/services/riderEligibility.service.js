// One canonical eligibility definition shared by local and interstate operations.
// New work only ever goes to ONLINE riders: never offline, suspended, unverified,
// inactive or BUSY ones. Jobs already assigned are unaffected.
const eligibleRiderFilter = ({ branchId, riderId } = {}) => ({
  ...(riderId ? { _id: riderId } : {}),
  ...(branchId ? { branchId } : {}),
  role: "DELIVERY_RIDER",
  status: "ACTIVE",
  riderVerificationStatus: "VERIFIED",
  availabilityStatus: "ONLINE",
});
const riderSummary = (rider) => ({
  ...rider,
  online: rider.availabilityStatus === "ONLINE",
  riderType: "RIDER",
  verified: rider.riderVerificationStatus === "VERIFIED",
});
module.exports = { eligibleRiderFilter, riderSummary };