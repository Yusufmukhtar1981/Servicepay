const test = require("node:test");
const assert = require("node:assert/strict");
const { canHideHistoryItem, historyVisibility, preferenceKey } =
  require("../services/customerHistoryVisibility.service");

test("failed and cancelled records can be hidden without changing original fields", () => {
  for (const status of ["FAILED", "CANCELLED", "CANCELED"]) {
    const item = { id: "transaction:one", status, amount: 450, reference: "original" };
    const before = JSON.stringify(item);
    const visible = historyVisibility(item, { [preferenceKey(item.id)]: { hidden: true } });
    assert.equal(visible.customerHidden, true);
    assert.equal(JSON.stringify(item), before);
    assert.equal(visible.amount, 450);
    assert.equal(visible.reference, "original");
  }
});
test("only pending records at least 24 hours old can be hidden", () => {
  const now = Date.now();
  assert.equal(canHideHistoryItem({ status: "PENDING", createdAt: new Date(now - 86400000) }, now), true);
  for (const createdAt of [null, undefined, "invalid", new Date(now), new Date(now + 1000)]) {
    assert.equal(canHideHistoryItem({ status: "PENDING", createdAt }, now), false);
  }
});
test("successful records always reappear after pending settlement; restore unhides", () => {
  const id = "transaction:one";
  const prefs = { [preferenceKey(id)]: { hidden: true } };
  for (const status of ["SUCCESSFUL", "REVERSED", "PROCESSING", "UNKNOWN"]) {
    assert.equal(historyVisibility({ id, status }, prefs).customerHidden, false);
  }
  assert.equal(historyVisibility({ id, status: "FAILED" },
    { [preferenceKey(id)]: { hidden: false } }).customerHidden, false);
});
test("preferences are bound to exact source identity", () => {
  assert.notEqual(preferenceKey("transaction:one"), preferenceKey("ledger:one"));
  assert.equal(historyVisibility({ id: "ledger:one", status: "FAILED" },
    { [preferenceKey("transaction:one")]: { hidden: true } }).customerHidden, false);
  assert.match(preferenceKey("$untrusted.lookup"), /^[a-f0-9]{64}$/);
});
