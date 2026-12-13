/**
 * Client for the upstream Assalam Telecom VTU API (/api/v2).
 * This replaces the old DataReloaded integration.
 *
 * Required environment variables:
 *   ASSALAM_API_URL  Supplier base URL INCLUDING the /api/v2 path, e.g.
 *                    https://spp-up10.onrender.com/api/v2
 *                    Must be a DIFFERENT deployment from this one — see the
 *                    self-call guard in getClient().
 *   ASSALAM_API_KEY  The API key issued to this platform, e.g. ak_live_xxxxxxxx
 *
 * Idempotency: every purchase carries a `requestId`. The upstream guarantees
 * that re-sending the same requestId never creates a second transaction or a
 * second charge, so timeouts / 5xx / 429 are retried with the SAME requestId.
 */
const axios = require("axios");
const { v4: uuid } = require("uuid");

// Mutable so tests can shrink the delays.
const timing = {
  requestTimeoutMs: 30000,
  maxAttempts: 2, // first try + one idempotent retry
  retryDelayMs: 1500,
  pendingPolls: 5, // how many times to re-check a PENDING transaction
  pendingPollDelayMs: 3000,
};

// Errors that mean OUR upstream account has a problem (wallet empty, key
// revoked, service off...). The customer must not be told to "fund your
// wallet" for these — it is the operator's wallet — so we hide the detail
// from the customer and log it loudly for the operator instead.
const OPERATOR_SIDE_CODES = new Set([
  "INSUFFICIENT_BALANCE",
  "INVALID_API_KEY",
  "API_ACCESS_SUSPENDED",
  "API_ACCESS_REVOKED",
  "SERVICE_DISABLED",
  "RATE_LIMIT_EXCEEDED",
]);

// Errors caused by the request itself; the upstream message is safe and
// useful to show (e.g. "Minimum airtime amount is 50.").
const REQUEST_SIDE_CODES = new Set([
  "INVALID_REQUEST",
  "INVALID_NETWORK",
  "INVALID_AMOUNT",
  "PLAN_NOT_FOUND",
]);

const UNAVAILABLE_MESSAGE =
  "Service temporarily unavailable. Please try again shortly.";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const newRequestId = () => `SPP-${uuid()}`;

const configError = (message) => {
  const error = new Error(message);
  error.isConfigError = true;
  return error;
};

const sameOrigin = (a, b) => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch (e) {
    return false;
  }
};

const getClient = () => {
  const baseURL = process.env.ASSALAM_API_URL;
  const apiKey = process.env.ASSALAM_API_KEY;
  if (!baseURL || !apiKey) {
    throw configError("ASSALAM_API_URL and ASSALAM_API_KEY must be set");
  }
  // If this app used ITSELF as its supplier, every purchase would call its own
  // /api/v2, which would call the supplier again, and so on — debiting the
  // wallet at each hop. Render sets RENDER_EXTERNAL_URL to this service's own
  // public URL, so refuse to start a loop.
  if (process.env.RENDER_EXTERNAL_URL && sameOrigin(baseURL, process.env.RENDER_EXTERNAL_URL)) {
    throw configError(
      "ASSALAM_API_URL points at this same deployment; it must be a different service or purchases would loop"
    );
  }
  return axios.create({
    baseURL: baseURL.replace(/\/+$/, ""),
    timeout: timing.requestTimeoutMs,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
  });
};

const describeError = (error) => {
  if (error.isConfigError) {
    return { httpStatus: null, code: "NOT_CONFIGURED", message: error.message };
  }
  if (error.response) {
    const { status, data } = error.response;
    return {
      httpStatus: status,
      code: data && data.code,
      message: data && data.message,
    };
  }
  return { httpStatus: null, code: "NETWORK_ERROR", message: error.message };
};

// No response at all (timeout, dropped connection, DNS) or a server-side
// hiccup: safe to retry ONLY because the request carries an idempotent key.
const isRetryable = (error) => {
  if (!error.response) return true;
  const { status } = error.response;
  return status === 429 || status >= 500;
};

const customerMessage = ({ code, message }) => {
  if (OPERATOR_SIDE_CODES.has(code)) return UNAVAILABLE_MESSAGE;
  if (REQUEST_SIDE_CODES.has(code) && message) return message;
  return "Transaction failed";
};

const logUpstreamError = (label, err, requestId) => {
  console.error(
    `[assalam-api] ${label} failed:`,
    JSON.stringify({
      requestId,
      httpStatus: err.httpStatus,
      code: err.code,
      message: err.message,
    })
  );
};

const send = async (method, path, { data, params } = {}) => {
  const client = getClient();
  let lastError;
  for (let attempt = 1; attempt <= timing.maxAttempts; attempt++) {
    try {
      const response = await client.request({ method, url: path, data, params });
      return response.data;
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === timing.maxAttempts) break;
      await sleep(timing.retryDelayMs);
    }
  }
  throw lastError;
};

// A PENDING transaction is normally resolved within seconds. Poll briefly so
// the customer gets a real answer; if it is still pending afterwards, the
// caller treats it as accepted and the webhook settles it later.
const waitForFinalStatus = async (txn) => {
  for (let i = 0; i < timing.pendingPolls; i++) {
    await sleep(timing.pendingPollDelayMs);
    try {
      const data = await send("get", `/transaction/${encodeURIComponent(txn.transactionId)}`);
      const record = data && data.transaction;
      if (record && record.status && record.status !== "PENDING") {
        return { ...txn, ...record };
      }
    } catch (error) {
      // keep polling; a transient lookup failure must not fail a paid purchase
    }
  }
  return txn;
};

/**
 * POSTs a purchase and resolves it to one of:
 *   { ok: true,  pending: false, transactionId, token }   delivered
 *   { ok: true,  pending: true,  transactionId }          accepted, not final yet
 *   { ok: false, message }                                not delivered -> caller must refund
 *
 * `message` on failures is always safe to show to a customer.
 */
const purchase = async (path, payload) => {
  const requestId = newRequestId();
  let data;
  try {
    data = await send("post", path, { data: { ...payload, requestId } });
  } catch (error) {
    const err = describeError(error);
    logUpstreamError(`POST ${path}`, err, requestId);
    if (error.isConfigError) {
      // Nothing was sent, so there is nothing to reconcile.
      return { ok: false, message: UNAVAILABLE_MESSAGE, requestId };
    }
    // A verdict of "no" from the upstream is definitive. With no verdict at
    // all (timeouts on every attempt) the purchase MAY have gone through, so
    // flag it for manual reconciliation using the requestId in the log.
    if (!error.response || error.response.status >= 500) {
      console.error(`[assalam-api] AMBIGUOUS outcome, reconcile requestId=${requestId}`);
    }
    return { ok: false, message: customerMessage(err), requestId };
  }

  let txn = data || {};
  if (txn.status === "PENDING" && txn.transactionId) {
    txn = await waitForFinalStatus(txn);
  }

  if (txn.status === "SUCCESS") {
    return { ok: true, pending: false, transactionId: txn.transactionId, token: txn.token || null, requestId };
  }
  if (txn.status === "PENDING") {
    return { ok: true, pending: true, transactionId: txn.transactionId, token: null, requestId };
  }
  // FAILED / REFUNDED / anything unexpected -> not delivered
  return { ok: false, message: txn.message || "Transaction failed", transactionId: txn.transactionId, requestId };
};

/**
 * Validates an electricity meter (read-only, no charge).
 *   { valid: true, name, address }
 *   { valid: false, unavailable: false, message }   the meter itself is invalid
 *   { valid: false, unavailable: true,  message }   could not reach/use the upstream
 */
const validateMeter = async ({ meterNumber, meterId, meterType }) => {
  try {
    const data = await send("post", "/validate/meter", {
      data: {
        meterNumber: String(meterNumber),
        meterId: String(meterId),
        ...(meterType ? { meterType: String(meterType).toLowerCase() } : {}),
      },
    });
    if (data && data.success === false) {
      return { valid: false, unavailable: false, message: data.message || "Meter could not be validated." };
    }
    return { valid: true, name: data.name, address: data.address };
  } catch (error) {
    const err = describeError(error);
    if (err.httpStatus === 400) {
      return { valid: false, unavailable: false, message: err.message || "Meter could not be validated." };
    }
    logUpstreamError("POST /validate/meter", err);
    return { valid: false, unavailable: true, message: "Unable to validate meter at this time." };
  }
};

module.exports = { purchase, validateMeter, timing, UNAVAILABLE_MESSAGE };
