"use strict";

// Marketing-only burst protection. Durable AI quota and idempotency remain
// enforced by the existing transactional workflow. Each server instance owns
// its own bounded burst counters; this is not a cross-instance spending limit.
function createLimiter({ now = Date.now, windowMs = 60000, maxActors = 10000,
  readLimit = 120, writeLimit = 60, generationLimit = 30 } = {}) {
  const actors = new Map();
  return (req, res, next) => {
    const time = now();
    const actor = String(req.user?._id || "");
    if (!actor) return res.status(401).json({ success: false, message: "Authentication required." });
    let bucket = actors.get(actor);
    if (!bucket || bucket.until <= time) {
      // Bounded memory even if many authorized accounts visit this process.
      for (const [key, value] of actors) if (value.until <= time) actors.delete(key);
      if (actors.size >= maxActors && !actors.has(actor)) {
        return res.status(503).json({ success: false, message: "Marketing request capacity is temporarily unavailable." });
      }
      bucket = { until: time + windowMs, read: 0, write: 0, generate: 0 };
      actors.set(actor, bucket);
    }
    const generation = req.method === "POST" && req.path === "/generate";
    const mode = generation ? "generate" : ["GET", "HEAD"].includes(req.method) ? "read" : "write";
    const limit = generation ? generationLimit : mode === "read" ? readLimit : writeLimit;
    if (bucket[mode] >= limit) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.until - time) / 1000))));
      return res.status(429).json({ success: false, message: "Too many marketing requests. Wait before trying again; no operation was started." });
    }
    bucket[mode]++;
    next();
  };
}

module.exports = { createLimiter };
