// Read-only projection of immutable MAIN wallet postings. Never reconstruct
// historical money from User.walletBalance, a provider response or a status.
const unavailable = () => ({
  balanceBefore: null,
  balanceAfter: null,
  walletMovementAmount: null,
  balanceSnapshot: { available: false, reason: "NO_RELIABLE_LEDGER_SNAPSHOT" },
});

const id = value => String(value?._id || value || "");
function validPosting(entry) {
  if (!["POSTED", "REVERSED"].includes(entry.status)) return false;
  const { openingBalance: before, closingBalance: after, amount } = entry;
  if (![before, after, amount].every(value =>
    typeof value === "number" && Number.isFinite(value) && value >= 0)) return false;
  if (amount <= 0 || !["CREDIT", "DEBIT"].includes(entry.direction)) return false;
  const expected = before + (entry.direction === "CREDIT" ? amount : -amount);
  // Permit machine floating-point noise, not a missing fee or a rounded balance.
  const tolerance = Number.EPSILON * Math.max(1, before, after, amount) * 8;
  return Math.abs(expected - after) <= tolerance;
}

function withBalanceSnapshot(item, entries, userId) {
  const result = { ...item, ...unavailable() };
  if (!userId) return result;
  const matches = entries.filter(entry => {
    if (id(entry.user) !== id(userId) || !validPosting(entry)) return false;
    if (item.source === "LEDGER") return id(entry._id) === item.sourceId;
    if (entry.direction !== item.direction) return false;
    // Refunds have their own posting. Never attach their later credit to the
    // original purchase merely because transactionId points to that purchase.
    if (entry.reversalOf && entry.reference !== item.reference) return false;
    const linked = (item.transactionId && id(entry.transactionId) === item.transactionId) ||
      (item.reference && entry.reference === item.reference);
    if (!linked) return false;
    return Math.abs(entry.amount - item.amount) <=
      Number.EPSILON * Math.max(1, entry.amount, item.amount) * 8;
  });
  // Ambiguous historical associations are not authoritative evidence.
  if (matches.length !== 1) return result;
  const entry = matches[0];
  return {
    ...item,
    balanceBefore: entry.openingBalance,
    balanceAfter: entry.closingBalance,
    walletMovementAmount: entry.amount,
    balanceSnapshot: {
      available: true,
      ledgerEntryId: id(entry._id),
      postedAt: entry.createdAt,
      direction: entry.direction,
      source: "IMMUTABLE_WALLET_LEDGER",
    },
  };
}

async function enrichBalanceSnapshots(items, userId, Ledger) {
  if (!items.length) return items;
  if (!Ledger?.find) return items.map(item => withBalanceSnapshot(item, [], userId));
  const references = [...new Set(items.map(item => item.reference).filter(Boolean))];
  const transactionIds = [...new Set(items.map(item => item.transactionId).filter(Boolean))];
  const ledgerIds = items.filter(item => item.source === "LEDGER").map(item => item.sourceId);
  const or = [
    ...(references.length ? [{ reference: { $in: references } }] : []),
    ...(transactionIds.length ? [{ transactionId: { $in: transactionIds } }] : []),
    ...(ledgerIds.length ? [{ _id: { $in: ledgerIds } }] : []),
  ];
  if (!or.length) return items.map(item => withBalanceSnapshot(item, [], userId));
  // A separate bounded lookup avoids losing old debit evidence when a recent
  // status update or refund falls on another history pagination boundary.
  const entries = await Ledger.find({ user: userId, $or: or })
    .select("_id user direction amount openingBalance closingBalance reference transactionId status reversalOf createdAt")
    .limit(501).lean();
  if (entries.length > 500) return items.map(item => withBalanceSnapshot(item, [], userId));
  return items.map(item => withBalanceSnapshot(item, entries, userId));
}

module.exports = { validPosting, withBalanceSnapshot, enrichBalanceSnapshots };
