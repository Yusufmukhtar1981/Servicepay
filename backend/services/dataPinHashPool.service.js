"use strict";
const { Worker } = require("node:worker_threads");
const path = require("node:path");

const unavailable = () => Object.assign(
  new Error("PIN verification is busy. Please try again using the same purchase request."),
  { code: "TRANSACTION_PIN_UNAVAILABLE", statusCode: 503 }
);

// Bounded, lazy and dependency-free. Never fall back to blocking API-thread
// hashing after overload/failure, and never log worker payloads or exceptions.
function createDataPinHashPool({ size = 2, maxQueued = 32, timeoutMs = 5000,
  createWorker = () => new Worker(path.join(__dirname, "dataPinHash.worker.cjs"), {
    workerData: { bcryptModule: require.resolve("bcryptjs") },
    env: {}, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 24, stackSizeMb: 2 },
  }) } = {}) {
  const slots = new Set(), queue = [];
  let closed = false;
  function discard(slot) {
    slots.delete(slot);
    slot.worker.removeAllListeners();
    slot.worker.on("error", () => {});
    void slot.worker.terminate();
  }
  function complete(slot, error, matches) {
    const job = slot.job;
    slot.job = null;
    slot.worker.unref();
    if (job) {
      clearTimeout(job.timer);
      job.pin = job.hash = undefined;
      if (error) job.reject(unavailable());
      else job.resolve(matches);
    }
  }
  function fail(slot) {
    if (!slots.has(slot)) return;
    complete(slot, true);
    discard(slot);
    pump();
  }
  function pump() {
    if (closed) return;
    while (queue.length) {
      let slot = [...slots].find(item => !item.job);
      if (!slot && slots.size < size) {
        try {
          const worker = createWorker();
          slot = { worker, job: null };
          slots.add(slot);
          const own = slot;
          worker.on("message", message => {
            if (!slots.has(own) || !own.job) return;
            if (message?.ok !== true || typeof message.matches !== "boolean") {
              fail(own); return;
            }
            complete(own, false, message.matches);
            pump();
          });
          worker.on("error", () => fail(own));
          worker.on("exit", () => fail(own));
          worker.unref();
        } catch (_) {
          const job = queue.shift();
          clearTimeout(job.timer);
          job.pin = job.hash = undefined;
          job.reject(unavailable());
          continue;
        }
      }
      if (!slot) break;
      const job = queue.shift();
      slot.job = job;
      slot.worker.ref();
      try { slot.worker.postMessage({ pin: job.pin, hash: job.hash }); }
      catch (_) { fail(slot); }
    }
  }
  return {
    compare(pin, hash) {
      if (closed || !/^\d{4}$/.test(pin) ||
          typeof hash !== "string" || !/^\$2[aby]\$\d{2}\$/.test(hash) ||
          queue.length >= maxQueued) return Promise.reject(unavailable());
      return new Promise((resolve, reject) => {
        const job = { pin, hash, resolve, reject };
        job.timer = setTimeout(() => {
          const index = queue.indexOf(job);
          if (index >= 0) {
            queue.splice(index, 1);
            job.pin = job.hash = undefined;
            reject(unavailable());
          } else {
            const slot = [...slots].find(item => item.job === job);
            if (slot) fail(slot);
          }
        }, timeoutMs);
        queue.push(job);
        pump();
      });
    },
    close() {
      closed = true;
      for (const job of queue.splice(0)) {
        clearTimeout(job.timer);
        job.pin = job.hash = undefined;
        job.reject(unavailable());
      }
      for (const slot of slots) {
        complete(slot, true);
        discard(slot);
      }
    },
    stats() { return { workers: slots.size, queued: queue.length,
      active: [...slots].filter(slot => slot.job).length }; },
  };
}
const pool = createDataPinHashPool();
module.exports = { createDataPinHashPool, compareDataPin: (pin, hash) => pool.compare(pin, hash),
  closeDataPinHashPool: () => pool.close() };
