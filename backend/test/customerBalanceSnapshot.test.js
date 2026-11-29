const test = require("node:test");
const assert = require("node:assert/strict");
const { withBalanceSnapshot, enrichBalanceSnapshots, validPosting } =
  require("../services/customerBalanceSnapshot.service");
const { mergeCustomerHistory, getCustomerHistoryItem } = require("../services/customerHistory.service");
const item = { source: "TRANSACTION", sourceId: "t1", transactionId: "t1",
  reference: "PAY-1", amount: 100, direction: "DEBIT", status: "SUCCESSFUL" };
const debit = { _id: "l1", user: "c1", transactionId: "t1", reference: "PAY-1",
  status: "POSTED", direction: "DEBIT", amount: 100, openingBalance: 500, closingBalance: 400 };

test("posted debits, credits and failed/pending purchases retain their actual posting snapshots", () => {
  for (const status of ["SUCCESSFUL", "PENDING", "FAILED", "REVERSED"]) {
    const result = withBalanceSnapshot({ ...item, status }, [debit], "c1");
    assert.equal(result.balanceBefore, 500);
    assert.equal(result.balanceAfter, 400);
    assert.equal(result.status, status);
  }
  const credit = { ...debit, direction: "CREDIT", openingBalance: 400, closingBalance: 500 };
  const result = withBalanceSnapshot({ ...item, direction: "CREDIT" }, [credit], "c1");
  assert.equal(result.balanceBefore, 400);
  assert.equal(result.balanceAfter, 500);
});

test("missing, null, unposted, inconsistent, ambiguous and other-customer evidence never creates a balance", () => {
  for (const entries of [[], [{ ...debit, user: "c2" }], [{ ...debit, openingBalance: null }],
    [{ ...debit, closingBalance: 399 }], [{ ...debit, status: "PENDING" }],
    [{ ...debit, amount: 101 }], [debit, { ...debit, _id: "duplicate" }]]) {
    const result = withBalanceSnapshot({ ...item, walletBalance: 9000 }, entries, "c1");
    assert.equal(result.balanceBefore, null);
    assert.equal(result.balanceAfter, null);
    assert.equal(result.balanceSnapshot.available, false);
  }
  assert.equal(validPosting({ ...debit, openingBalance: "500" }), false);
  assert.equal(withBalanceSnapshot(item, [debit], null).balanceBefore, null);
});

test("refund has its own credit snapshots and cannot replace original debit snapshots", () => {
  const refund = { ...debit, _id: "refund-ledger", reference: "REFUND-1", reversalOf: "l1",
    direction: "CREDIT", openingBalance: 350, closingBalance: 450 };
  assert.equal(withBalanceSnapshot(item, [debit, refund], "c1").balanceAfter, 400);
  const result = withBalanceSnapshot({ ...item, reference: "REFUND-1", direction: "CREDIT" }, [debit, refund], "c1");
  assert.equal(result.balanceBefore, 350);
  assert.equal(result.balanceAfter, 450);
});

test("same reference transfer exposes only the authenticated customer's direction and balance", () => {
  const receiver = { ...debit, user: "c2", direction: "CREDIT", openingBalance: 20, closingBalance: 120 };
  assert.equal(withBalanceSnapshot(item, [debit, receiver], "c1").balanceBefore, 500);
  const received = withBalanceSnapshot({ ...item, direction: "CREDIT" }, [debit, receiver], "c2");
  assert.equal(received.balanceBefore, 20);
  assert.equal(received.balanceAfter, 120);
});

test("ledger-only funding, Marketplace, refund and other services retain their own immutable posting", () => {
  for (const service of ["WALLET_FUNDING", "MARKETPLACE", "REFUND", "AIRTIME", "DATA",
    "ELECTRICITY", "CABLE", "EXAM_PIN", "DELIVERY"]) {
    const rows = mergeCustomerHistory({ userId: "c1", ledgerEntries: [{ ...debit, service }] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].balanceBefore, 500);
    assert.equal(rows[0].balanceAfter, 400);
    assert.equal(rows[0].type, service);
  }
});

test("bounded lookup scopes every query to the customer and finds evidence outside page dates", async () => {
  let filter;
  const model = { find(value) { filter = value; return {
    select() { return this; }, limit(n) { assert.equal(n, 501); return this; },
    async lean() { return [debit]; },
  }; } };
  const [result] = await enrichBalanceSnapshots([item], "c1", model);
  assert.equal(filter.user, "c1");
  assert.equal(filter.createdAt, undefined);
  assert.equal(result.balanceBefore, 500);
});

test("direct transaction details use customer-owned evidence and retain the canonical identifier", async () => {
  const models = {
    Transaction: { findOne(filter) {
      assert.equal(filter.$or[0].customerId, "c1");
      return { setOptions() { return this; }, async lean() { return {
        _id: "t1", reference: "PAY-1", amount: 100, serviceType: "DATA", status: "PENDING",
      }; } };
    } },
    LedgerEntry: { find(filter) {
      assert.equal(filter.user, "c1");
      return { select() { return this; }, limit() { return this; }, async lean() { return [debit]; } };
    } },
  };
  const result = await getCustomerHistoryItem({ userId: "c1", lookupId: "transaction:t1", models });
  assert.equal(result.id, "transaction:t1");
  assert.equal(result.balanceAfter, 400);
});
