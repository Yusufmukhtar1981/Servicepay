"use strict";
// No credentials, identities, database handles or application bootstrap here.
const { parentPort, workerData } = require("node:worker_threads");
const bcrypt = require(workerData.bcryptModule);
parentPort.on("message", ({ pin, hash }) => {
  try {
    // The algorithm and stored work factor are unchanged. This CPU work runs
    // on an isolated thread, not in the API's JavaScript event loop.
    parentPort.postMessage({ ok: true, matches: bcrypt.compareSync(pin, hash) });
  } catch (_) {
    parentPort.postMessage({ ok: false });
  }
});
