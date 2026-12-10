"use strict";

const http = require("node:http");
const https = require("node:https");
const axios = require("axios");

/**
 * Shared HTTP/HTTPS keep-alive connection pool for external financial & VTU
 * providers (ClubKonnect, Telecom Abode, SecureWaveNG). Reusing persistent
 * sockets avoids repeated TCP + TLS handshakes (~300–900 ms per request).
 */
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 64,
  maxFreeSockets: 16,
  scheduling: "lifo",
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 64,
  maxFreeSockets: 16,
  scheduling: "lifo",
});

const providerHttpClient = axios.create({
  httpAgent,
  httpsAgent,
  timeout: 25000,
  headers: {
    Connection: "keep-alive",
  },
});

module.exports = {
  httpAgent,
  httpsAgent,
  providerHttpClient,
};
