"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const marketing = require("../services/marketingAiProvider.service");
const shared = require("../services/aiProvider.service");

function fixture(t, dedicated = "marketing-mock-only") {
  const keys = ["MARKETING_OPENAI_API_KEY", "OPENAI_API_KEY", "AI_API_KEY",
    "AI_PROVIDER", "AI_MODEL", "AI_API_URL", "AI_TIMEOUT_MS"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.OPENAI_API_KEY = "shared-mock-only";
  process.env.AI_PROVIDER = "openai";
  process.env.AI_MODEL = "gpt-4o-mini";
  delete process.env.AI_API_URL; delete process.env.AI_TIMEOUT_MS;
  if (dedicated === undefined) delete process.env.MARKETING_OPENAI_API_KEY;
  else process.env.MARKETING_OPENAI_API_KEY = dedicated;
}
const input = { systemPrompt: "Hausa or English review-only fixture.",
  message: "Draft fixture.", budgetAuthorized: true };

test("Marketing credential changes neither shared configuration nor its authorization header", async t => {
  fixture(t);
  const sharedBefore = shared.getProviderConfig();
  let calls = 0;
  const draft = await marketing.getProviderReply({ ...input,
    requester: { post: async (url, body, config) => {
      calls++;
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      assert.equal(config.headers.Authorization, "Bearer marketing-mock-only");
      assert.equal(config.maxRedirects, 0);
      assert.equal(config.maxContentLength, 128 * 1024);
      assert.equal(config.timeout, 15000);
      assert.equal(body.model, "gpt-4o-mini");
      assert.equal(body.messages[0].content, input.systemPrompt);
      return { data: { choices: [{ message: { content: "Review this draft." } }] } };
    } } });
  assert.equal(draft, "Review this draft."); assert.equal(calls, 1);
  assert.deepEqual(shared.getProviderConfig(), sharedBefore);
  await shared.getProviderReply({ ...input, requester: { post: async (_url, _body, config) => {
    assert.equal(config.headers.Authorization, "Bearer shared-mock-only");
    return { data: { choices: [{ message: { content: "Shared unchanged." } }] } };
  } } });
});

test("Marketing-only credential works without a shared key and cannot leak to a custom shared URL", async t => {
  fixture(t);
  delete process.env.OPENAI_API_KEY; delete process.env.AI_API_KEY;
  process.env.AI_PROVIDER = "different-provider";
  process.env.AI_API_URL = "https://untrusted.example.test/chat";
  await marketing.getProviderReply({ ...input, requester: { post: async (url, _body, config) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(config.headers.Authorization, "Bearer marketing-mock-only");
    return { data: { choices: [{ message: { content: "Isolated." } }] } };
  } } });
  assert.equal(shared.getProviderConfig().apiUrl, "https://untrusted.example.test/chat");
  assert.equal(shared.getProviderConfig().apiKey, "");
});

test("absent override preserves existing provider; a blank override cannot fall back to shared credentials", async t => {
  fixture(t);
  delete process.env.MARKETING_OPENAI_API_KEY;
  assert.deepEqual(marketing.getProviderConfig(), shared.getProviderConfig());
  let calls = 0;
  const requester = { post: async (_url, _body, config) => {
    calls++; assert.equal(config.headers.Authorization, "Bearer shared-mock-only");
    return { data: { choices: [{ message: { content: "Legacy path." } }] } };
  } };
  assert.equal(await marketing.getProviderReply({ ...input, requester }), "Legacy path.");
  process.env.MARKETING_OPENAI_API_KEY = "  ";
  assert.equal(await marketing.getProviderReply({ ...input, requester }), null);
  assert.equal(calls, 1);
});

test("denied budgets never dispatch even with a dedicated credential", async t => {
  fixture(t);
  assert.equal(await marketing.getProviderReply({ ...input, budgetAuthorized: false,
    requester: { post: async () => assert.fail("Must not dispatch.") } }), null);
});

for (const status of [401, 403, 429, 502]) {
  test(`upstream ${status} never retries or falls back to the shared credential`, async t => {
    fixture(t); let calls = 0;
    const failure = Object.assign(new Error("private-mock-response"), { response: { status } });
    await assert.rejects(marketing.getProviderReply({ ...input, requester: { post: async () => {
      calls++; throw failure;
    } } }), error => error === failure);
    assert.equal(calls, 1);
    assert.equal(process.env.OPENAI_API_KEY, "shared-mock-only");
  });
}

test("timeout is bounded and invalid provider responses cannot become successful drafts", async t => {
  fixture(t); process.env.AI_TIMEOUT_MS = "900000";
  await assert.rejects(marketing.getProviderReply({ ...input, requester: { post: async (_url, _body, config) => {
    assert.equal(config.timeout, 60000);
    return { data: { choices: [{ message: { content: "" } }] } };
  } } }), error => error.code === "MARKETING_AI_INVALID_RESPONSE");
});
