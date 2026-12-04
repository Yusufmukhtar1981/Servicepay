"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { describeFailure, logFailure } = require("../services/marketingAiDiagnostics.service");
const requestId = "6d61726b6574696e67736574";
const expectedKeys = ["event", "requestId", "kind", "upstreamStatus", "transportCode", "providerCode"].sort();

test("HTTP failures retain only a numeric status and exact allowlisted error codes", () => {
  for (const status of [400, 401, 403, 429, 500, 502, 503]) {
    const result = describeFailure({ code: "ERR_BAD_REQUEST",
      response: { status, data: { error: { code: "insufficient_quota" } } } }, requestId);
    assert.deepEqual(Object.keys(result).sort(), expectedKeys);
    assert.equal(result.kind, "HTTP_ERROR");
    assert.equal(result.upstreamStatus, status);
    assert.equal(result.transportCode, "ERR_BAD_REQUEST");
    assert.equal(result.providerCode, "insufficient_quota");
    assert.equal(result.requestId, requestId);
  }
});
test("timeouts, connection, DNS and TLS failures retain allowlisted transport codes", () => {
  for (const code of ["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND",
    "EAI_AGAIN", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED"]) {
    const result = describeFailure({ code }, requestId);
    assert.equal(result.kind, "TRANSPORT_ERROR");
    assert.equal(result.transportCode, code);
    assert.equal(result.upstreamStatus, null);
    assert.equal(result.providerCode, null);
  }
});
test("invalid generated replies have a fixed diagnostic kind, not their contents", () => {
  const result = describeFailure({ code: "MARKETING_AI_INVALID_RESPONSE", message: "private reply" }, requestId);
  assert.equal(result.kind, "INVALID_PROVIDER_RESPONSE");
  assert.equal(result.transportCode, null);
  assert.equal(result.upstreamStatus, null);
});
test("raw errors, credentials, headers, URLs, prompts and customer fields never reach logs", () => {
  const privateValue = "DO_NOT_LOG_PRIVATE_SENTINEL";
  const error = {
    name: privateValue, message: privateValue, stack: privateValue,
    code: "ERR_BAD_RESPONSE",
    config: { url: "https://example.test/" + privateValue,
      headers: { Authorization: "Bearer " + privateValue }, data: { prompt: privateValue } },
    response: { status: 503, headers: { "set-cookie": privateValue },
      data: { error: { code: "rate_limit_exceeded", message: privateValue },
        email: privateValue, customerId: privateValue } },
    toJSON() { throw Error("The exception must not be serialized"); },
  };
  const lines = [];
  logFailure(error, requestId, line => lines.push(line));
  assert.equal(lines.length, 1);
  assert.equal(typeof lines[0], "string");
  assert(!lines[0].includes(privateValue));
  const saved = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(saved).sort(), expectedKeys);
  assert.equal(saved.upstreamStatus, 503);
  assert.equal(saved.providerCode, "rate_limit_exceeded");
});
test("unknown error values cannot inject tokens, multiline content or arbitrary provider codes", () => {
  const injected = "PRIVATE_SENTINEL\nFORGED_LOG";
  const result = describeFailure({ code: injected,
    response: { status: injected, data: { error: { code: injected } } } }, injected);
  assert.equal(result.kind, "UNCLASSIFIED");
  assert.equal(result.upstreamStatus, null);
  assert.equal(result.transportCode, null);
  assert.equal(result.providerCode, null);
  assert.equal(result.requestId, null);
  assert(!JSON.stringify(result).includes("PRIVATE_SENTINEL"));
});
test("status is never coerced from a string or arbitrary object", () => {
  for (const status of ["401", -1, 0, 99, 600, NaN, Infinity, 401.5, { toString() { throw Error(); } }]) {
    assert.equal(describeFailure({ response: { status } }, requestId).upstreamStatus, null);
  }
});
test("null, primitive and unknown failures produce bounded unclassified metadata", () => {
  for (const error of [null, undefined, "private text", 42, false, new Error("private text")]) {
    assert.equal(describeFailure(error, requestId).kind, "UNCLASSIFIED");
  }
});
test("hostile getters and a failing log sink cannot interrupt failure handling", () => {
  const error = new Proxy({}, { get() { throw Error("private value"); } });
  assert.doesNotThrow(() => describeFailure(error, requestId));
  assert.doesNotThrow(() => logFailure(error, requestId, () => { throw Error("sink failed"); }));
});
