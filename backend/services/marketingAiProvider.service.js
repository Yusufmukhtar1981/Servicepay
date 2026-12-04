"use strict";

// Native Marketing-only credential boundary. Never changes the shared provider
// configuration, credentials or its consumers (including customer support).
const axios = require("axios");
const shared = require("./aiProvider.service");

function hasDedicatedCredential() {
  return Object.prototype.hasOwnProperty.call(process.env, "MARKETING_OPENAI_API_KEY");
}

function getProviderConfig() {
  const existing = shared.getProviderConfig();
  if (!hasDedicatedCredential()) return existing;
  return {
    provider: "openai",
    apiKey: String(process.env.MARKETING_OPENAI_API_KEY || "").trim(),
    model: existing.model,
    // A dedicated OpenAI key must never follow a shared custom provider URL.
    apiUrl: "https://api.openai.com/v1/chat/completions",
  };
}

async function getProviderReply({ systemPrompt, message, budgetAuthorized = false, requester } = {}) {
  // Preserve the existing path until a dedicated Marketing credential has
  // deliberately been configured. An empty override fails closed.
  if (!hasDedicatedCredential()) {
    return shared.getProviderReply({
      systemPrompt, message, budgetAuthorized,
      requester: requester || { post: (url, body, config) => axios.post(url, body, {
        ...config, timeout: Math.min(Number(config.timeout) > 0 ? Number(config.timeout) : 15000, 60000),
        maxRedirects: 0, maxContentLength: 128 * 1024,
      }) },
    });
  }
  const config = getProviderConfig();
  if (!budgetAuthorized || !config.apiKey) return null;
  // One dispatch only. No SDK retry, credential fallback or redirects after an
  // authentication failure, timeout, rate limit or ambiguous response.
  const response = await (requester || axios).post(config.apiUrl, {
    model: config.model,
    temperature: 0.2,
    max_tokens: 500,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: message },
    ],
  }, {
    timeout: Math.min(Number(process.env.AI_TIMEOUT_MS) > 0 ? Number(process.env.AI_TIMEOUT_MS) : 15000, 60000),
    maxRedirects: 0,
    maxContentLength: 128 * 1024,
    headers: { Accept: "application/json", "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}` },
  });
  const reply = response?.data?.choices?.[0]?.message?.content;
  if (typeof reply !== "string" || !reply.trim()) {
    throw Object.assign(new Error("Invalid Marketing draft response."), { code: "MARKETING_AI_INVALID_RESPONSE" });
  }
  return reply.slice(0, 4000);
}

module.exports = { getProviderConfig, getProviderReply };
