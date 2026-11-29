const test = require("node:test");
const assert = require("node:assert/strict");
const history = require("../services/customerHistory.service");
const User = require("../models/user.model");
let item, preferences, updates, lookups;
history.getCustomerHistoryItem = async args => { lookups.push(args); return item; };
User.findById = () => ({ select() { return this; }, async lean() {
  return { customerHistoryVisibility: preferences };
} });
User.updateOne = async (filter, update) => { updates.push({ filter, update }); return { matchedCount: 1 }; };
const { setTransactionVisibility } = require("../controllers/transaction.controller");
const { preferenceKey } = require("../services/customerHistoryVisibility.service");
const req = hidden => ({
  user: { _id: "customer-a", role: "CUSTOMER" },
  params: { id: "transaction:owned" }, body: { hidden },
});
const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});
test.beforeEach(() => {
  item = { id: "transaction:owned", status: "FAILED", amount: 100 };
  preferences = {}; updates = []; lookups = [];
});
test("hide is customer-scoped and updates only presentation preferences, not money", async () => {
  const res = response();
  await setTransactionVisibility(req(true), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(lookups, [{ userId: "customer-a", lookupId: "transaction:owned" }]);
  assert.equal(updates[0].filter._id, "customer-a");
  assert.ok(updates[0].filter.$or[1].$expr, "capacity admission must be atomic");
  assert.ok(Object.keys(updates[0].update.$set)
    .every(key => key.startsWith("customerHistoryVisibility.")));
  assert.equal(item.amount, 100);
});
test("successful records and fresh pending records cannot be hidden", async () => {
  for (const status of ["SUCCESSFUL", "PENDING", "PROCESSING", "UNKNOWN"]) {
    item = { id: "transaction:owned", status, createdAt: new Date() };
    const res = response();
    await setTransactionVisibility(req(true), res);
    assert.equal(res.statusCode, 409);
  }
  assert.equal(updates.length, 0);
});
test("missing or foreign records cannot acquire preferences", async () => {
  item = null;
  const res = response(); await setTransactionVisibility(req(true), res);
  assert.equal(res.statusCode, 404);
  assert.equal(updates.length, 0);
});
test("restore works even if the transaction subsequently succeeded", async () => {
  item.status = "SUCCESSFUL";
  const res = response(); await setTransactionVisibility(req(false), res);
  assert.equal(res.statusCode, 200);
  assert.equal(updates[0].update.$set[`customerHistoryVisibility.${preferenceKey(item.id)}.hidden`], false);
});
test("reject staff, missing sessions and malformed hide values", async () => {
  for (const user of [null, { _id: "staff", role: "HEAD_OFFICE" }]) {
    const res = response(); await setTransactionVisibility({ ...req(true), user }, res);
    assert.equal(res.statusCode, 403);
  }
  const res = response(); await setTransactionVisibility(req("true"), res);
  assert.equal(res.statusCode, 400);
  assert.equal(updates.length, 0);
});
