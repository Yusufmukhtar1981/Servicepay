"use strict";
// Explicit, additive provisioning only. These definitions deliberately do not
// change Mongoose's startup schema inventory or invoke syncIndexes/dropIndexes.
const definitions = [
  { key: { provider: 1, serviceType: 1, status: 1,
    "providerResponse.dataSuccessEffects.commission.status": 1,
    "providerResponse.dataSuccessEffects.commission.nextAttemptAt": 1,
    "providerResponse.dataSuccessEffects.commission.leaseUntil": 1, createdAt: 1, _id: 1 },
    name: "commission_outbox_due_v1",
    partialFilterExpression: { "providerResponse.dataSuccessEffects.commission.key": { $type: "string" } } },
  { key: { provider: 1, serviceType: 1, status: 1,
    "providerResponse.airtimeCommissionRecovery.status": 1,
    "providerResponse.airtimeCommissionRecovery.nextAttemptAt": 1,
    "providerResponse.airtimeCommissionRecovery.leaseUntil": 1, createdAt: 1, _id: 1 },
    name: "airtime_commission_outbox_due_v1",
    partialFilterExpression: { "providerResponse.airtimeLifecycle.version": 1 } },
];
for (const [suffix, path] of [
  ["legacy", "providerResponse.dataSuccessEffects.commission"],
  ["airtime", "providerResponse.airtimeCommissionRecovery"],
]) definitions.push({
  name: `commission_${suffix}_reversal_due_v1`,
  key: { [`${path}.origin`]: 1, [`${path}.reversalCompletedAt`]: 1,
    [`${path}.reversalNextAttemptAt`]: 1, createdAt: 1, _id: 1 },
  partialFilterExpression: {
    [`${path}.origin`]: "LEGACY_ASYNC_V1",
    $or: [
      { status: { $in: ["FAILED", "REFUNDED", "REVERSED"] } },
      { reversalLedgerEntryId: { $type: "objectId" } },
      { dispatchStatus: { $in: ["REFUNDED", "REVERSED"] } },
    ],
  },
});
module.exports = { definitions };
