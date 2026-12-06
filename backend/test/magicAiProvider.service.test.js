const test = require("node:test");
const assert = require("node:assert/strict");
const { getMagicProviderConfig, getMagicProviderReply } = require("../services/magicAiProvider.service");
const { getProviderReply } = require("../services/aiProvider.service");

test("Magic config never falls back to Support, Marketing or managed-proxy credentials", () => {
  const env = { OPENAI_API_KEY: "support-fixture", MARKETING_OPENAI_API_KEY: "marketing-fixture",
    AI_INTEGRATIONS_OPENAI_API_KEY: "proxy-fixture", AI_MODEL: "unbounded-model" };
  const config = getMagicProviderConfig(env);
  assert.equal(config.apiKey, "");
  assert.equal(config.model, "gpt-4o-mini");
  assert.equal(config.apiUrl, "https://api.openai.com/v1/chat/completions");
  assert.deepEqual(env, { OPENAI_API_KEY: "support-fixture",
    MARKETING_OPENAI_API_KEY: "marketing-fixture", AI_INTEGRATIONS_OPENAI_API_KEY: "proxy-fixture",
    AI_MODEL: "unbounded-model" });
});

test("no Magic credential or missing budget authorization prevents any external request", async () => {
  for (const [config, budgetAuthorized] of [
    [getMagicProviderConfig({}), true],
    [getMagicProviderConfig({ MAGIC_OPENAI_API_KEY: "magic-fixture" }), false],
  ]) {
    assert.equal(await getMagicProviderReply({ config, budgetAuthorized,
      requester: { post: () => assert.fail("No provider request allowed") } }), null);
  }
});

test("scoped Magic credential, model, bounded timeout and empty history reach the shared adapter", async () => {
  const config = getMagicProviderConfig({ MAGIC_OPENAI_API_KEY: "magic-fixture",
    MAGIC_AI_MODEL: "gpt-4.1-mini" });
  let calls = 0;
  const reply = await getMagicProviderReply({
    config, budgetAuthorized: true, systemPrompt: "Classify only", message: "A safe request",
    history: [{ role: "USER", message: "This must not be forwarded" }],
    requester: { post: async (url, body, options) => {
      calls++;
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      assert.equal(options.headers.Authorization, "Bearer magic-fixture");
      assert.equal(options.timeout, 10000);
      assert.equal(body.model, "gpt-4.1-mini");
      assert.equal(body.max_tokens, 500);
      assert.equal(body.messages.length, 2);
      assert.equal(body.messages[1].content, "A safe request");
      return { data: { choices: [{ message: { content: '{"serviceId":"data"}' } }] } };
    } },
  });
  assert.equal(reply, '{"serviceId":"data"}');
  assert.equal(calls, 1);
});

test("unsupported models and destinations cannot receive even a fixture Magic credential", async () => {
  const good = getMagicProviderConfig({ MAGIC_OPENAI_API_KEY: "magic-fixture" });
  for (const config of [{ ...good, apiUrl: "https://untrusted.invalid/" },
    { ...good, model: "unbounded-model" }, { ...good, provider: "other" }]) {
    await assert.rejects(getMagicProviderReply({ config, budgetAuthorized: true,
      requester: { post: () => assert.fail("Credential must not leave") } }),
    /configuration is unavailable/);
  }
});

test("the adapter extension preserves explicit non-Magic configuration and timeout bounds", async () => {
  const original = { provider: "openai", apiKey: "support-fixture", model: "existing-model",
    apiUrl: "https://existing-provider.invalid/chat" };
  const result = await getProviderReply({ config: original, budgetAuthorized: true,
    timeoutMs: 999999, systemPrompt: "Original caller", message: "Original",
    requester: { post: async (url, body, options) => {
      assert.equal(url, original.apiUrl);
      assert.equal(options.headers.Authorization, "Bearer support-fixture");
      assert.equal(body.model, "existing-model");
      assert.equal(options.timeout, 15000);
      return { data: { choices: [{ message: { content: "Original reply" } }] } };
    } } });
  assert.equal(result, "Original reply");
  assert.equal(original.apiKey, "support-fixture");
});
