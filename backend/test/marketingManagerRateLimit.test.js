"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLimiter } = require("../services/marketingManagerRateLimit.service");

function call(limiter, { actor = "admin-a", method = "GET", path = "/workspace" } = {}) {
  const result = { next: false, headers: {} };
  const res = {
    set(name, value) { result.headers[name] = value; return res; },
    status(value) { result.status = value; return res; },
    json(body) { result.body = body; return res; },
  };
  limiter({ user: actor ? { _id: actor } : null, method, path }, res, () => { result.next = true; });
  return result;
}

test("marketing burst limits isolate actors, reads, writes and generation", () => {
  const limiter = createLimiter({ readLimit: 1, writeLimit: 1, generationLimit: 1 });
  assert.equal(call(limiter).next, true);
  assert.equal(call(limiter).status, 429);
  assert.equal(call(limiter, { actor: "admin-b" }).next, true);
  assert.equal(call(limiter, { method: "PATCH" }).next, true);
  assert.equal(call(limiter, { method: "PATCH" }).status, 429);
  assert.equal(call(limiter, { method: "POST", path: "/generate" }).next, true);
  assert.equal(call(limiter, { method: "POST", path: "/generate" }).status, 429);
});

test("blocked request never reaches the operation; retry window expires", () => {
  let time = 1000;
  const limiter = createLimiter({ now: () => time, windowMs: 10000, readLimit: 1 });
  call(limiter);
  const blocked = call(limiter);
  assert.equal(blocked.next, false);
  assert.equal(blocked.headers["Retry-After"], "10");
  time += 10000;
  assert.equal(call(limiter).next, true);
});

test("actor capacity is bounded, expires, and never evicts active protection", () => {
  let time = 0;
  const limiter = createLimiter({ now: () => time, maxActors: 1, readLimit: 1 });
  assert.equal(call(limiter).next, true);
  assert.equal(call(limiter, { actor: "admin-b" }).status, 503);
  assert.equal(call(limiter).status, 429);
  time = 60000;
  assert.equal(call(limiter, { actor: "admin-b" }).next, true);
  assert.equal(call(limiter, { actor: "" }).status, 401);
});
