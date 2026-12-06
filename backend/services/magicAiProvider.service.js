"use strict";

const axios = require("axios");
const { getProviderReply } = require("./aiProvider.service");
const ENDPOINT = "https://api.openai.com/v1/chat/completions";
const MODELS = new Set(["gpt-4o-mini", "gpt-4.1-mini"]);

// No fallback to Support, Marketing or the workspace-local managed proxy.
function getMagicProviderConfig(env = process.env) {
  return { provider: "openai", apiUrl: ENDPOINT,
    apiKey: String(env.MAGIC_OPENAI_API_KEY || "").trim(),
    model: String(env.MAGIC_AI_MODEL || "gpt-4o-mini").trim() };
}

const boundedRequester = {
  post: (url, body, options) => axios.post(url, body, {
    ...options, maxRedirects: 0, maxContentLength: 32768, maxBodyLength: 16384,
  }),
};

async function getMagicProviderReply({
  systemPrompt, message, budgetAuthorized = false,
  config = getMagicProviderConfig(), requester = boundedRequester,
} = {}) {
  if (!budgetAuthorized || !config.apiKey) return null;
  if (config.provider !== "openai" || config.apiUrl !== ENDPOINT || !MODELS.has(config.model)) {
    throw new Error("Magic AI configuration is unavailable.");
  }
  // Explicit scoped configuration; the shared adapter's default callers retain
  // their original configuration and budgets, and no process env is mutated.
  return getProviderReply({ systemPrompt, message, history: [], budgetAuthorized,
    config, requester, timeoutMs: 10000 });
}

module.exports = { getMagicProviderConfig, getMagicProviderReply };
