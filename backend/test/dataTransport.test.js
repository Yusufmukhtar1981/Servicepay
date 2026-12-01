const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createTelecomAbodeService } = require("../services/telecomAbode.service");

async function fixture(handler, run) {
  const server = http.createServer(handler);
  let connections = 0;
  server.on("connection", () => { connections++; });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/api`, () => connections);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
test("default DATA transport reuses a loopback connection for sequential status checks", async () => {
  let gets = 0;
  await fixture((req, res) => {
    gets++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "pending", service: "data",
      "request-id": req.url.split("/").at(-1), amount: 90 }));
  }, async (baseUrl, connections) => {
    const service = createTelecomAbodeService({ baseUrl, apiKey: "fixture-only" });
    for (let i = 0; i < 3; i++) await service.getTransactionByRequestId("DATA-transport-fixture");
    assert.equal(gets, 3);
    assert.equal(connections(), 1);
  });
});
test("DATA transport timeout stays uncertain and does not retry the HTTP request", async () => {
  let requests = 0;
  await fixture((_, res) => {
    requests++;
    setTimeout(() => res.end("{}"), 80);
  }, async baseUrl => {
    const service = createTelecomAbodeService({ baseUrl, apiKey: "fixture-only", timeout: 10 });
    await assert.rejects(service.getTransactionByRequestId("DATA-timeout-fixture"),
      { code: "PROVIDER_REQUEST_UNCERTAIN" });
    assert.equal(requests, 1);
  });
});
test("catalog network and plan reads overlap without admitting unvalidated metadata", async () => {
  const waiting = [];
  let timer;
  await fixture((req, res) => {
    waiting.push({ req, res });
    if (!timer) timer = setTimeout(() => {
      for (const item of waiting) if (!item.res.writableEnded) {
        item.res.writeHead(503); item.res.end("{}");
      }
    }, 2000);
    if (waiting.length !== 2) return;
    clearTimeout(timer);
    for (const { req, res } of waiting) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(req.url.includes("get-networks") ? [
        { id: 1, network: "MTN" }, { id: 2, network: "Airtel" },
        { id: 3, network: "Glo" }, { id: 4, network: "9mobile" },
      ] : { status: "success", data_plans: [{ plan_id: 187, network: "MTN",
        datasize: "200MB", price: 90, day: "4 days", type: "HOT" }] }));
    }
  }, async baseUrl => {
    const service = createTelecomAbodeService({ baseUrl, apiKey: "fixture-only" });
    try { assert.equal((await service.getDataPlans()).length, 1); }
    finally { clearTimeout(timer); }
    assert.equal(waiting.length, 2);
  });
});
test("paid DATA redirects cannot repeat a POST", async () => {
  let posts = 0, redirected = 0;
  await fixture((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.includes("get-networks")) return res.end(JSON.stringify([
      { id: 1, network: "MTN" }, { id: 2, network: "Airtel" },
      { id: 3, network: "Glo" }, { id: 4, network: "9mobile" },
    ]));
    if (req.url.endsWith("data_plans")) return res.end(JSON.stringify({
      status: "success", data_plans: [{ plan_id: 187, network: "MTN",
        datasize: "200MB", price: 90, day: "4 days", type: "HOT" }],
    }));
    if (req.url === "/repeated") { redirected++; return res.end("{}"); }
    posts++;
    res.writeHead(307, { Location: "/repeated" });
    res.end("{}");
  }, async baseUrl => {
    const service = createTelecomAbodeService({ baseUrl, apiKey: "fixture-only", audit() {},
      transactionModel: { findOneAndUpdate: async () => ({ _id: "fixture" }) } });
    await service.getDataPlans();
    await assert.rejects(service.purchaseData({ transactionId: "fixture",
      network: 1, phone: "08000000001", plan: 187, request_id: "DATA-redirect-fixture" }),
    { code: "PROVIDER_HTTP_ERROR" });
    assert.equal(posts, 1);
    assert.equal(redirected, 0);
  });
});

test("an overlapping catalog refresh cannot erase an admitted purchase's validated metadata", async () => {
  let hold = false, release;
  let entered;
  const refreshing = new Promise(resolve => { entered = resolve; });
  const service = createTelecomAbodeService({ apiKey: "fixture-only", audit() {},
    transactionModel: { findOneAndUpdate: async () => ({ _id: "fixture" }) },
    transport: async config => {
      if (config.url.includes("get-networks")) {
        if (hold) {
          entered();
          await new Promise(resolve => { release = resolve; });
        }
        return { status: 200, data: [
          { id: 1, network: "MTN" }, { id: 2, network: "Airtel" },
          { id: 3, network: "Glo" }, { id: 4, network: "9mobile" },
        ] };
      }
      if (config.method === "GET") return { status: 200, data: {
        status: "success", data_plans: [{ plan_id: 187, network: "MTN",
          datasize: "200MB", price: 90, day: "4 days", type: "HOT" }],
      } };
      return { status: 200, data: { service: "data", status: "success",
        "request-id": config.data["request-id"], amount: 90 } };
    },
  });
  await service.getDataPlans();
  hold = true;
  const refresh = service.getDataPlans();
  await refreshing;
  try {
    assert.equal((await service.purchaseData({ transactionId: "fixture",
      network: 1, phone: "08000000001", plan: 187,
      request_id: "DATA-refresh-fixture" })).status, "SUCCESS");
  } finally { release(); await refresh; }
});
