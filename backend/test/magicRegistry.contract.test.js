const test = require("node:test");
const assert = require("node:assert/strict");
const magic = require("../services/magicAssistant.service");

test("Cable cannot be advertised as payable by a legacy enabled flag", async () => {
  const rows = magic.registryFrom({ services: { cableTvEnabled: true } });
  const cable = rows.find(row => row.id === "cableTv");
  assert.equal(cable.available, false);
  assert.equal(cable.reason, "WORKFLOW_NOT_IMPLEMENTED");
  await assert.rejects(magic.interpret({ message: "Pay DSTV subscription", services: rows,
    provider: () => assert.fail("Do not infer or purchase unavailable Cable") }),
  { statusCode: 409, code: "SERVICE_UNAVAILABLE" });
});

test("delivery tracking resolves to the read-only Delivery status workflow", async () => {
  const services = magic.registryFrom({ services: {} });
  for (const message of ["Track my delivery", "Show delivery history", "Duba matsayin kaya"]) {
    const result = await magic.interpret({ message, services,
      provider: () => assert.fail("Known status requests do not spend AI credits") });
    assert.equal(result.interpretation.serviceId, "deliveryStatus");
    assert.equal(result.interpretation.requiresConfirmation, true);
    assert.equal(result.aiUsed, false);
  }
});

test("marketplace order status has its own registered read-only handoff", async () => {
  const services = magic.registryFrom({ services: {} });
  for (const message of ["Track my order", "Show my orders in marketplace", "Duba matsayin oda"]) {
    const result = await magic.interpret({ message, services,
      provider: () => assert.fail("Known order queries do not spend AI credits") });
    assert.equal(result.interpretation.serviceId, "marketplaceOrders");
    assert.equal(result.aiUsed, false);
  }
});
