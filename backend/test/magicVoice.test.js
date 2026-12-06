"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createService, validateWave, safeSpeech, MAX_PCM } = require("../services/magicVoice.service");
const env = { MAGIC_VOICE_ENABLED: "true", MAGIC_VOICE_CAPABILITIES_VERIFIED: "true",
  MAGIC_VOICE_COST_BOUND_VERIFIED: "true", MAGIC_VOICE_ID: "abcdefghijklmnopqrst",
  MAGIC_VOICE_TTS_MODEL: "eleven_v4_turbo", MAGIC_VOICE_STT_MODEL: "scribe_v3" };
const userId = "a".repeat(24), requestId = "voice-test-reference-01";
function wav(seconds = 5) {
  const b = Buffer.alloc(44 + seconds * 32000);
  b.write("RIFF"); b.writeUInt32LE(b.length - 8, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36);
  b.writeUInt32LE(b.length - 44, 40); b[44] = 1;
  return b;
}
for (const seconds of [5, 20, 45, 59, 60]) {
  test(`complete ${seconds}-second wave accepted without silence segmentation`, () => {
    assert.equal(validateWave(wav(seconds)), seconds);
  });
}
test("rejects excess duration, wrong codec, corrupt lengths and empty audio", () => {
  assert.throws(() => validateWave(wav(61)), { code: "INVALID_MAGIC_AUDIO" });
  const bad = wav(); bad.writeUInt32LE(44100, 24);
  assert.throws(() => validateWave(bad));
  assert.throws(() => validateWave(wav().subarray(0, 100)));
  const silent = wav(); silent[44] = 0;
  assert.throws(() => validateWave(silent), { code: "EMPTY_MAGIC_AUDIO" });
  assert.equal(MAX_PCM, 1920000);
});
test("voice fails closed before reservation when verification/cost/provider gates are missing", async () => {
  let reservations = 0;
  const s = createService({ env: {}, reserve: async () => { reservations++; return true; } });
  assert.equal(s.capabilities().enabled, false);
  await assert.rejects(s.transcribe({ userId, requestId, bytes: wav() }),
    { code: "MAGIC_VOICE_NOT_READY" });
  assert.equal(reservations, 0);
});
test("completed Hausa transcription is returned for review only; duplicate calls share one provider attempt", async () => {
  let calls = 0; const costs = [];
  const s = createService({ env, reserve: async x => { costs.push(x.reservationMicroUsd); return true; },
    transport: async (path, options) => {
      calls++;
      assert.equal(path, "/v1/speech-to-text");
      assert.equal(options.body.get("language_code"), "hau");
      assert.equal(options.body.get("file").size, wav().length);
      return Response.json({ text: "Ina son MTN data 2GB" });
    } });
  const args = { userId, requestId, bytes: wav(), language: "ha" };
  const result = await Promise.all(Array.from({ length: 12 }, () => s.transcribe(args)));
  assert.equal(result[0], "Ina son MTN data 2GB");
  assert.equal(calls, 1); assert.deepEqual(costs, [100000]);
  await assert.rejects(s.transcribe({ ...args, bytes: wav(20) }), { code: "VOICE_REQUEST_CONFLICT" });
});
test("mixed language leaves detection automatic; English is explicit", async () => {
  const languages = [];
  const s = createService({ env, reserve: async () => true, transport: async (_p, o) => {
    languages.push(o.body.get("language_code"));
    return Response.json({ text: "Magic, ina son MTN data please" });
  } });
  await s.transcribe({ userId, requestId, bytes: wav(), language: "auto" });
  await s.transcribe({ userId, requestId: requestId + "2", bytes: wav(), language: "en" });
  assert.deepEqual(languages, [null, "eng"]);
});
test("Hausa/English synthesis reads existing guidance, never calls the chat model", async () => {
  const costs = [], spoken = [];
  const s = createService({ env, reserve: async x => { costs.push(x.reservationMicroUsd); return true; },
    transport: async (path, o) => {
      assert.match(path, /^\/v1\/text-to-speech\/[a-z]{20}\?output_format=mp3_44100_64$/);
      spoken.push(JSON.parse(o.body));
      return new Response(Buffer.alloc(300, 1), { headers: { "content-type": "audio/mpeg" } });
    } });
  const args = { userId, requestId, text: "Which network?", language: "en" };
  assert.equal((await s.synthesize(args)).length, 300);
  await s.synthesize(args);
  await s.synthesize({ ...args, requestId: requestId + "ha", text: "Wane network?", language: "ha" });
  assert.deepEqual(costs, [500000, 500000]);
  assert.deepEqual(spoken.map(x => x.language_code), ["en", "ha"]);
});
test("ambiguous timeouts and upstream 401 are sanitized, retained and never retried", async () => {
  for (const throws of [true, false]) {
    let calls = 0, reservations = 0;
    const s = createService({ env, reserve: async () => { reservations++; return true; },
      transport: async () => {
        calls++;
        if (throws) throw Error("sensitive upstream detail must never escape");
        return new Response("sensitive provider body", { status: 401 });
      } });
    const args = { userId, requestId, bytes: wav() };
    for (let i = 0; i < 2; i++) {
      await assert.rejects(s.transcribe(args), e =>
        !e.message.includes("sensitive") && e.code.startsWith("MAGIC_VOICE_UPSTREAM"));
    }
    assert.equal(calls, 1); assert.equal(reservations, 1);
  }
});
test("budget exhaustion never contacts provider", async () => {
  let calls = 0;
  const s = createService({ env, reserve: async () => false,
    transport: async () => { calls++; } });
  await assert.rejects(s.transcribe({ userId, requestId, bytes: wav() }),
    { code: "MAGIC_DAILY_LIMIT_REACHED", statusCode: 429 });
  assert.equal(calls, 0);
});
test("rejects private values, unbounded speech and unknown languages before any spend", async () => {
  for (const text of ["Call 08012345678", "PIN: 1234", "password: hidden", "x".repeat(401)]) {
    assert.throws(() => safeSpeech(text), { code: "PRIVATE_MAGIC_SPEECH" });
  }
  const s = createService({ env, reserve: async () => { throw Error("must not reserve"); } });
  await assert.rejects(s.synthesize({ userId, requestId, text: "Hello", language: "xx" }),
    { code: "INVALID_VOICE_LANGUAGE" });
});
test("different customers cannot retrieve each other's audio cache", async () => {
  let calls = 0;
  const s = createService({ env, reserve: async () => true, transport: async () => {
    calls++; return new Response(Buffer.alloc(300, calls), { headers: { "content-type": "audio/mpeg" } });
  } });
  const args = { userId, requestId, text: "Which network?", language: "en" };
  const a = await s.synthesize(args);
  const b = await s.synthesize({ ...args, userId: "b".repeat(24) });
  assert.notDeepEqual(a, b); assert.equal(calls, 2);
});
test("oversized upstream audio is rejected instead of playing a partial response", async () => {
  const s = createService({ env, reserve: async () => true, transport: async () =>
    new Response(Buffer.alloc(1024 * 1024 + 1), { headers: { "content-type": "audio/mpeg" } }) });
  await assert.rejects(s.synthesize({ userId, requestId, text: "Which network?", language: "en" }),
    { code: "INVALID_VOICE_RESPONSE" });
});
