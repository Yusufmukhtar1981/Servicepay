/**
 * Shared rate limiter, priority request queue, TTL cache, and controlled backoff
 * for VTUGATE API calls (documented limit: 60 requests / minute per API key).
 *
 * Priority order (lowest number executes first):
 *   1 = PURCHASE        (customer data buy)
 *   2 = RECONCILIATION  (transaction status / requery)
 *   3 = BALANCE         (account details)
 *   4 = PLAN_SYNC       (service discovery / plan catalog fetch)
 */

const PRIORITY = Object.freeze({
  PURCHASE: 1,
  RECONCILIATION: 2,
  BALANCE: 3,
  PLAN_SYNC: 4,
});

const DEFAULT_MAX_PER_MINUTE = 55; // Leave headroom below 60 req/min hard cap
const DEFAULT_WINDOW_MS = 60_000;

class VtugateRateLimiter {
  constructor({
    maxPerMinute = DEFAULT_MAX_PER_MINUTE,
    windowMs = DEFAULT_WINDOW_MS,
    nowFn = () => Date.now(),
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {}) {
    this.maxPerMinute = maxPerMinute;
    this.windowMs = windowMs;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;
    this.buckets = new Map(); // bucketKey -> { timestamps: number[], queue: [], draining: boolean, backoffUntil: number }
    this.cache = new Map(); // cacheKey -> { value, expiresAt }
    this.metrics = {
      executed: 0,
      queued: 0,
      rateLimited429: 0,
      cacheHits: 0,
    };
  }

  _getBucket(bucketKey) {
    if (!this.buckets.has(bucketKey)) {
      this.buckets.set(bucketKey, {
        timestamps: [],
        queue: [],
        draining: false,
        backoffUntil: 0,
      });
    }
    return this.buckets.get(bucketKey);
  }

  _pruneTimestamps(bucket, now) {
    const cutoff = now - this.windowMs;
    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }
  }

  getCached(key) {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (this.nowFn() >= hit.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    this.metrics.cacheHits += 1;
    return hit.value;
  }

  setCached(key, value, ttlMs) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    this.cache.set(key, {
      value,
      expiresAt: this.nowFn() + ttlMs,
    });
  }

  invalidateCache(prefix = "") {
    if (!prefix) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  notifyRateLimited(bucketKey, retryAfterMs = 5000) {
    const bucket = this._getBucket(bucketKey);
    const delay = Math.max(1000, Math.min(60_000, Number(retryAfterMs) || 5000));
    bucket.backoffUntil = Math.max(bucket.backoffUntil, this.nowFn() + delay);
    this.metrics.rateLimited429 += 1;
  }

  getWindowStats(bucketKey = "SANDBOX") {
    const bucket = this._getBucket(bucketKey);
    const now = this.nowFn();
    this._pruneTimestamps(bucket, now);
    return {
      bucketKey,
      usedInWindow: bucket.timestamps.length,
      maxPerMinute: this.maxPerMinute,
      remainingInWindow: Math.max(0, this.maxPerMinute - bucket.timestamps.length),
      queued: bucket.queue.length,
      backoffActive: bucket.backoffUntil > now,
      backoffRemainingMs: Math.max(0, bucket.backoffUntil - now),
      metrics: { ...this.metrics },
    };
  }

  schedule(bucketKey, priority, taskFn, { maxWaitMs = 25_000 } = {}) {
    const bucket = this._getBucket(bucketKey);
    const enqueuedAt = this.nowFn();
    return new Promise((resolve, reject) => {
      bucket.queue.push({
        priority: Number(priority) || PRIORITY.PLAN_SYNC,
        enqueuedAt,
        maxWaitMs,
        taskFn,
        resolve,
        reject,
      });
      // Stable priority ordering: lower priority number first, FIFO within same priority
      bucket.queue.sort((a, b) =>
        a.priority !== b.priority ? a.priority - b.priority : a.enqueuedAt - b.enqueuedAt,
      );
      if (bucket.queue.length > 1) {
        this.metrics.queued += 1;
      }
      this._drain(bucketKey);
    });
  }

  async _drain(bucketKey) {
    const bucket = this._getBucket(bucketKey);
    if (bucket.draining) return;
    bucket.draining = true;
    try {
      while (bucket.queue.length > 0) {
        const now = this.nowFn();
        this._pruneTimestamps(bucket, now);

        const next = bucket.queue[0];
        if (now - next.enqueuedAt > next.maxWaitMs) {
          bucket.queue.shift();
          const err = new Error("VTUGATE rate-limit queue wait exceeded.");
          err.code = "VTUGATE_RATE_LIMIT_TIMEOUT";
          err.statusCode = 429;
          next.reject(err);
          continue;
        }

        if (bucket.backoffUntil > now) {
          const waitMs = Math.min(bucket.backoffUntil - now, 5000);
          await this.sleepFn(waitMs);
          continue;
        }

        if (bucket.timestamps.length >= this.maxPerMinute) {
          const oldest = bucket.timestamps[0];
          const waitMs = Math.max(50, Math.min(oldest + this.windowMs - now + 25, 5000));
          await this.sleepFn(waitMs);
          continue;
        }

        bucket.queue.shift();
        bucket.timestamps.push(this.nowFn());
        this.metrics.executed += 1;

        try {
          const result = await next.taskFn();
          next.resolve(result);
        } catch (err) {
          if (err && (err.statusCode === 429 || err.code === "VTUGATE_RATE_LIMITED")) {
            const retryAfter = Number(err.retryAfterMs) || 5000;
            this.notifyRateLimited(bucketKey, retryAfter);
          }
          next.reject(err);
        }
      }
    } finally {
      bucket.draining = false;
    }
  }
}

const sharedLimiter = new VtugateRateLimiter();

module.exports = {
  PRIORITY,
  VtugateRateLimiter,
  sharedLimiter,
};
