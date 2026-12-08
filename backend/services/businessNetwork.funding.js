"use strict";
// Admission policy only. Never reject or reverse a verified incoming transfer.
const { M, P } = require("./businessNetwork.service");
const GENERAL_MINIMUM_KOBO = 10000;
function merchantMinimum(_doc) {
  return GENERAL_MINIMUM_KOBO;
}
async function policy(user) {
  const merchant = user?.role === "CUSTOMER" && await M.Profile.exists({
    owner: user._id || user.id, kind: "MERCHANT", status: "APPROVED",
  });
  return { category: merchant ? "MERCHANT" : "CUSTOMER", minimumKobo: GENERAL_MINIMUM_KOBO,
    scope: "INDIVIDUAL_FUNDING_REQUEST",
    incomingTransfers: "Verified incoming transfers retain existing settlement and credit protection." };
}
function validateAmount(amount, minimumKobo = GENERAL_MINIMUM_KOBO) {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 ||
      !Number.isSafeInteger(Math.round(amount * 100)) ||
      Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6)
    P.fail("Enter a valid funding amount with at most two decimal places.", "NETWORK_FUNDING_AMOUNT_INVALID");
  if (Math.round(amount * 100) < minimumKobo)
    P.fail(`The minimum wallet funding amount is ₦${(minimumKobo / 100).toLocaleString("en-NG")}.`,
      "NETWORK_FUNDING_BELOW_MINIMUM");
  return Math.round(amount * 100);
}
module.exports = { GENERAL_MINIMUM_KOBO, merchantMinimum, policy, validateAmount };
