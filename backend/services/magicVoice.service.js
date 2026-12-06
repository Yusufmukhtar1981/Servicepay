"use strict";
const crypto = require("node:crypto");
const magic = require("./magicAssistant.service");

const MAX_PCM = 16000 * 2 * 60;
const error = (message, code, statusCode = 503) =>
  Object.assign(new Error(message), { code, statusCode });

function validateWave(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 3244 || bytes.length > MAX_PCM + 44 ||
      bytes.toString("ascii", 0, 4) !== "RIFF" ||
      bytes.toString("ascii", 8, 12) !== "WAVE" ||
      bytes.toString("ascii", 12, 16) !== "fmt " ||
      bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1 ||
      bytes.readUInt16LE(22) !== 1 || bytes.readUInt32LE(24) !== 16000 ||
      bytes.readUInt32LE(28) !== 32000 || bytes.readUInt16LE(32) !== 2 ||
      bytes.readUInt16LE(34) !== 16 || bytes.toString("ascii", 36, 40) !== "data" ||
      bytes.readUInt32LE(40) !== bytes.length - 44 ||
      bytes.readUInt32LE(4) !== bytes.length - 8 || (bytes.length - 44) % 2 !== 0) {
    throw error("Record up to 60 seconds of mono 16 kHz audio.", "INVALID_MAGIC_AUDIO", 400);
  }
  if (!bytes.subarray(44).some(b => b !== 0)) {
    throw error("No speech was captured. Please record again.", "EMPTY_MAGIC_AUDIO", 400);
  }
  return (bytes.length - 44) / 32000;
}

function safeSpeech(text) {
  if (typeof text !== "string" || !text.trim() || text.length > 400 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) ||
      /\d[\d ,.\-]{2,}\d/.test(text) ||
      /\b(?:password|passcode|secret|api.?key|token)\s*[:=]/i.test(text)) {
    throw error("Only non-sensitive Magic guidance can be spoken.", "PRIVATE_MAGIC_SPEECH", 400);
  }
  return text.trim();
}

// Runtime adapter, never exposed to Flutter. No shared OpenAI/Support/Marketing
// credential is read. Render needs a separately approved Magic-only voice key;
// its environment does not inherit the workspace connector's identity.
function createTransport(env = process.env) {
  return async (path, options) => {
    if (env.MAGIC_ELEVENLABS_API_KEY) {
      return fetch("https://api.elevenlabs.io" + path, { ...options,
        redirect: "error", headers: { ...options.headers,
          "xi-api-key": env.MAGIC_ELEVENLABS_API_KEY } });
    }
    if (!env.REPL_ID && !env.REPLIT_DEPLOYMENT) {
      throw error("Magic voice is not configured on this server.", "MAGIC_VOICE_NOT_CONFIGURED");
    }
    // Optional in the external legacy backend; provided by this workspace.
    const { ReplitConnectors } = await import("@replit/connectors-sdk");
    return new ReplitConnectors({ retryUnauthorized: false })
      .proxy("elevenlabs", path, options);
  };
}

function createService({ env = process.env, transport = createTransport(env),
  reserve = magic.reserveBudget, now = Date.now } = {}) {
  const jobs = new Map();
  let cacheBytes = 0;
  function enabled() {
    // Verification gates are server-owned, never accepted from a Customer.
    return env.MAGIC_VOICE_ENABLED === "true" &&
      env.MAGIC_VOICE_CAPABILITIES_VERIFIED === "true" &&
      env.MAGIC_VOICE_COST_BOUND_VERIFIED === "true" &&
      /^[A-Za-z0-9]{20}$/.test(env.MAGIC_VOICE_ID || "") &&
      ["eleven_v3", "eleven_v4_turbo"].includes(env.MAGIC_VOICE_TTS_MODEL) &&
      ["scribe_v2", "scribe_v3"].includes(env.MAGIC_VOICE_STT_MODEL);
  }
  function prune() {
    for (const [key, job] of jobs) if (job.expires <= now()) {
      jobs.delete(key); cacheBytes -= job.size || 0;
    }
  }
  async function once({ userId, requestId, kind, fingerprint, cost }, work) {
    if (!enabled()) throw error("Magic voice is not yet verified on this server. Please type your request.",
      "MAGIC_VOICE_NOT_READY");
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId || "") ||
        !/^[a-fA-F0-9]{24}$/.test(String(userId))) {
      throw error("A valid voice request reference is required.", "INVALID_VOICE_REQUEST", 400);
    }
    prune();
    const key = `${userId}:${kind}:${requestId}`;
    const previous = jobs.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw error("This voice reference was used for different audio.", "VOICE_REQUEST_CONFLICT", 409);
      }
      return previous.promise;
    }
    if (jobs.size >= 16 || cacheBytes > 16 * 1024 * 1024) {
      throw error("Voice is busy. Please type instead.", "MAGIC_VOICE_BUSY", 429);
    }
    const job = { fingerprint, expires: now() + 120000, size: 0 };
    // Claim before any asynchronous reservation/provider request.
    jobs.set(key, job);
    const expiry = setTimeout(() => {
      if (jobs.get(key) === job) { jobs.delete(key); cacheBytes -= job.size || 0; }
    }, 120000);
    expiry.unref?.();
    job.promise = (async () => {
      if (!await reserve({ reservationMicroUsd: cost })) {
        throw error("Magic's daily voice and AI budget has been reached. Please type your request.",
          "MAGIC_DAILY_LIMIT_REACHED", 429);
      }
      // Never refund or automatically retry an uncertain provider attempt.
      const result = await work();
      job.size = Buffer.isBuffer(result) ? result.length : Buffer.byteLength(result);
      cacheBytes += job.size;
      return result;
    })();
    // Retain failed attempts too, without an unhandled rejection.
    job.promise.catch(() => {});
    return job.promise;
  }
  async function checked(path, options) {
    let response;
    try {
      response = await transport(path, { ...options,
        signal: AbortSignal.timeout(30000) });
    } catch (_) { throw error("The speech service could not be reached. Nothing was submitted to Magic.",
      "MAGIC_VOICE_UPSTREAM_UNAVAILABLE"); }
    if (!response.ok) {
      // Do not expose upstream bodies, credentials, transcripts or audio.
      throw error("The speech service rejected this request. Please use text.",
        `MAGIC_VOICE_UPSTREAM_${response.status}`);
    }
    return response;
  }
  async function boundedBody(response, max) {
    const reader = response.body?.getReader();
    if (!reader) throw error("Invalid speech response.", "INVALID_VOICE_RESPONSE");
    const chunks = []; let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > max) throw error("Speech response exceeded its limit.", "INVALID_VOICE_RESPONSE");
        chunks.push(Buffer.from(value));
      }
    } catch (e) { await reader.cancel().catch(() => {}); throw e; }
    return Buffer.concat(chunks);
  }
  return {
    capabilities: () => ({ enabled: enabled(), maxSeconds: 60, dailyLimitUsd: 2,
      languages: enabled() ? ["en", "ha", "auto"] : [],
      cloudProvider: "ElevenLabs", transcriptReviewRequired: true }),
    async transcribe({ userId, requestId, bytes, language = "auto" }) {
      validateWave(bytes);
      if (!["en", "ha", "auto"].includes(language)) throw error("Choose English, Hausa or mixed.",
        "INVALID_VOICE_LANGUAGE", 400);
      return once({ userId, requestId, kind: "stt", cost: 100000,
        fingerprint: crypto.createHash("sha256").update(bytes).update(language).digest("hex") },
      async () => {
        const form = new FormData();
        form.append("file", new Blob([bytes], { type: "audio/wav" }), "command.wav");
        form.append("model_id", env.MAGIC_VOICE_STT_MODEL);
        form.append("tag_audio_events", "false");
        form.append("diarize", "false");
        if (language !== "auto") form.append("language_code", language === "ha" ? "hau" : "eng");
        const response = await checked("/v1/speech-to-text", { method: "POST", body: form });
        const body = await boundedBody(response, 65536);
        let text;
        try { text = JSON.parse(body).text; } catch (_) {}
        if (typeof text !== "string" || !text.trim() || text.length > 2000) {
          throw error("No clear command was transcribed. Please record again or type.",
            "EMPTY_MAGIC_TRANSCRIPT", 422);
        }
        return text.trim();
      });
    },
    async synthesize({ userId, requestId, text, language }) {
      const safe = safeSpeech(text);
      if (!["en", "ha"].includes(language)) throw error("Choose Hausa or English speech.",
        "INVALID_VOICE_LANGUAGE", 400);
      return once({ userId, requestId, kind: "tts", cost: 500000,
        fingerprint: crypto.createHash("sha256").update(safe).update(language).digest("hex") },
      async () => {
        const response = await checked(`/v1/text-to-speech/${env.MAGIC_VOICE_ID}?output_format=mp3_44100_64`,
          { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: safe, model_id: env.MAGIC_VOICE_TTS_MODEL,
              language_code: language }) });
        if (!String(response.headers.get("content-type")).toLowerCase().startsWith("audio/")) {
          throw error("Invalid audio response.", "INVALID_VOICE_RESPONSE");
        }
        const bytes = await boundedBody(response, 1024 * 1024);
        if (bytes.length < 128) throw error("Empty audio response.", "INVALID_VOICE_RESPONSE");
        return bytes;
      });
    },
  };
}
module.exports = { createService, createTransport, validateWave, safeSpeech, MAX_PCM };
