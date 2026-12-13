const assert = require("assert");
const http = require("http");
const crypto = require("crypto");
const { stubModule } = require("./stubModule");

/**
 * Tests the upstream (Assalam /api/v2) integration against a REAL local HTTP
 * server, so request bodies, headers, retries and timeouts are exercised for
 * real. Also covers the signed webhook with the DB models stubbed.
 */
module.exports = async function runSupplierClientTests() {
  console.log("\n--- supplierClient / supplier wrappers / assalam webhook tests ---");

  // ---------- local fake upstream ----------
  const received = []; // every request the server saw
  let script = []; // one handler per expected request, consumed in order

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : null,
      };
      received.push(entry);
      const handler = script.shift();
      if (!handler) {
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ success: false, code: "TEST_NO_HANDLER" }));
      }
      handler(req, res, entry);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const json = (status, body) => (req, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const hangUp = (req) => req.socket.destroy(); // simulates a dropped connection
  const never = () => {}; // never answers -> client timeout
  const reset = (...handlers) => {
    received.length = 0;
    script = handlers;
  };

  process.env.ASSALAM_API_URL = `http://127.0.0.1:${port}/api/v2/`; // trailing slash on purpose
  process.env.ASSALAM_API_KEY = "ak_live_testkey";

  // Fresh copies of the real modules (other tests stub these paths).
  const load = (p) => {
    delete require.cache[require.resolve(p)];
    return require(p);
  };
  const supplierClient = load("../Controllers/APICALLS/supplierClient");
  const buyAirtime = load("../Controllers/APICALLS/Airtime/buyAirtime");
  const buyData = load("../Controllers/APICALLS/Data/Data");
  const buyElectricity = load("../Controllers/APICALLS/Electricity/electricity");
  Object.assign(supplierClient.timing, {
    requestTimeoutMs: 250,
    retryDelayMs: 5,
    pendingPolls: 3,
    pendingPollDelayMs: 5,
  });

  const silenceErrors = async (fn) => {
    const original = console.error;
    console.error = () => {};
    try {
      return await fn();
    } finally {
      console.error = original;
    }
  };

  const ok = (overrides = {}) => ({
    success: true,
    status: "SUCCESS",
    transactionId: "AST-OK1",
    service: "AIRTIME",
    ...overrides,
  });

  try {
    // ================= AIRTIME =================
    // 1. Correct request is sent; success maps to the legacy return shape.
    reset(json(200, ok()));
    let r = await buyAirtime({ network: "1", mobile_number: "08012345678", amount: "1000" });
    assert.strictEqual(r.status, true);
    assert.strictEqual(r.apiResponseId, "AST-OK1");
    assert.strictEqual(r.msg, "MTN airtime purchase successful");
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].method, "POST");
    assert.strictEqual(received[0].url, "/api/v2/airtime", "trailing slash in base URL must be tolerated");
    assert.strictEqual(received[0].headers.authorization, "Bearer ak_live_testkey");
    assert.strictEqual(received[0].body.phone, "08012345678");
    assert.strictEqual(received[0].body.network, "MTN");
    assert.strictEqual(received[0].body.amount, 1000, "amount must be sent as a number");
    assert.ok(/^SPP-/.test(received[0].body.requestId), "a requestId must be generated");
    console.log("  ✓ airtime: correct request, auth header, legacy return shape");

    // 2. Airtime uses 4 for 9MOBILE; unknown / prototype-key networks never hit the network.
    reset(json(200, ok()));
    r = await buyAirtime({ network: 4, mobile_number: "0901", amount: 100 });
    assert.strictEqual(received[0].body.network, "9MOBILE");
    reset();
    for (const bad of ["9", "6", "constructor", undefined]) {
      r = await buyAirtime({ network: bad, mobile_number: "0901", amount: 100 });
      assert.strictEqual(r.status, false);
    }
    assert.strictEqual(received.length, 0, "invalid networks must not call the upstream");
    console.log("  ✓ airtime: 9MOBILE=4, invalid networks rejected locally");

    // 3. Upstream wallet empty (402) is hidden from the customer and not retried.
    reset(json(402, { success: false, code: "INSUFFICIENT_BALANCE", message: "Insufficient wallet balance." }));
    r = await silenceErrors(() => buyAirtime({ network: "1", mobile_number: "0801", amount: 500 }));
    assert.strictEqual(r.status, false);
    assert.strictEqual(r.msg, supplierClient.UNAVAILABLE_MESSAGE);
    assert.ok(!/fund|wallet/i.test(r.msg), "customer must never be told to fund the operator's wallet");
    assert.strictEqual(received.length, 1, "4xx must not be retried");
    console.log("  ✓ airtime: 402 hidden from customer, not retried");

    // 4. Request-side errors surface the upstream message.
    reset(json(400, { success: false, code: "INVALID_AMOUNT", message: "Minimum airtime amount is 50." }));
    r = await silenceErrors(() => buyAirtime({ network: "1", mobile_number: "0801", amount: 10 }));
    assert.strictEqual(r.status, false);
    assert.strictEqual(r.msg, "Minimum airtime amount is 50.");
    console.log("  ✓ airtime: request errors surface a useful message");

    // 5. 5xx then success: retried with the SAME requestId (idempotent).
    reset(json(500, { success: false, code: "INTERNAL_ERROR" }), json(200, ok({ transactionId: "AST-RETRY" })));
    r = await silenceErrors(() => buyAirtime({ network: "2", mobile_number: "0805", amount: 200 }));
    assert.strictEqual(r.status, true);
    assert.strictEqual(r.apiResponseId, "AST-RETRY");
    assert.strictEqual(received.length, 2);
    assert.strictEqual(received[0].body.requestId, received[1].body.requestId, "retry must reuse the requestId");
    console.log("  ✓ airtime: 5xx retried with the same requestId");

    // 6. Dropped connection then success: same.
    reset(hangUp, json(200, ok()));
    r = await silenceErrors(() => buyAirtime({ network: "3", mobile_number: "0802", amount: 300 }));
    assert.strictEqual(r.status, true);
    assert.strictEqual(received[0].body.requestId, received[1].body.requestId);
    console.log("  ✓ airtime: dropped connection retried with the same requestId");

    // 7. Timeout on every attempt: fails safe (refund) and flags for reconciliation.
    reset(never, never);
    const errors = [];
    const originalError = console.error;
    console.error = (...a) => errors.push(a.join(" "));
    r = await buyAirtime({ network: "1", mobile_number: "0801", amount: 500 });
    console.error = originalError;
    assert.strictEqual(r.status, false);
    assert.strictEqual(received.length, 2, "exactly maxAttempts attempts");
    assert.ok(errors.some((e) => e.includes("AMBIGUOUS") && e.includes(received[0].body.requestId)),
      "ambiguous outcome must be logged with the requestId");
    console.log("  ✓ airtime: total timeout fails safe and logs the requestId for reconciliation");

    // 8. PENDING resolved by polling.
    reset(
      json(200, ok({ status: "PENDING", transactionId: "AST-P1" })),
      json(200, { success: true, transaction: { transactionId: "AST-P1", status: "PENDING" } }),
      json(200, { success: true, transaction: { transactionId: "AST-P1", status: "SUCCESS" } })
    );
    r = await buyAirtime({ network: "1", mobile_number: "0801", amount: 500 });
    assert.strictEqual(r.status, true);
    assert.strictEqual(r.pending, false);
    assert.strictEqual(received[1].method, "GET");
    assert.strictEqual(received[1].url, "/api/v2/transaction/AST-P1");
    console.log("  ✓ airtime: PENDING is polled until SUCCESS");

    // 9. PENDING that resolves to FAILED must be reported as failure (-> refund).
    reset(
      json(200, ok({ status: "PENDING", transactionId: "AST-P2" })),
      json(200, { success: true, transaction: { transactionId: "AST-P2", status: "FAILED" } })
    );
    r = await buyAirtime({ network: "1", mobile_number: "0801", amount: 500 });
    assert.strictEqual(r.status, false);
    console.log("  ✓ airtime: PENDING -> FAILED is reported as failure");

    // 10. Still PENDING after polling: accepted, flagged pending, reference kept for the webhook.
    reset(json(200, ok({ status: "PENDING", transactionId: "AST-P3" })), json(500, {}), json(500, {}), json(500, {}));
    r = await silenceErrors(() => buyAirtime({ network: "1", mobile_number: "0801", amount: 500 }));
    assert.strictEqual(r.status, true);
    assert.strictEqual(r.pending, true);
    assert.strictEqual(r.apiResponseId, "AST-P3");
    console.log("  ✓ airtime: unresolved PENDING is accepted with its reference for the webhook");

    // 11. FAILED from upstream -> failure with its message.
    reset(json(200, ok({ success: false, status: "FAILED", message: "Recipient number invalid" })));
    r = await buyAirtime({ network: "1", mobile_number: "0801", amount: 500 });
    assert.strictEqual(r.status, false);
    assert.strictEqual(r.msg, "Recipient number invalid");
    console.log("  ✓ airtime: upstream FAILED reported as failure");

    // ================= DATA =================
    // 12. Data: 9MOBILE is 6, planCode is a string, our plan id is passed through.
    reset(json(200, ok({ service: "DATA", transactionId: "AST-D1" })));
    r = await buyData({ network: "6", mobile_number: "08099999999", plan: 406 });
    assert.strictEqual(r.status, true);
    assert.strictEqual(r.msg, "Data Purchase successful");
    assert.deepStrictEqual(r.data, { apiResponseId: "AST-D1" });
    assert.strictEqual(received[0].url, "/api/v2/data");
    assert.strictEqual(received[0].body.network, "9MOBILE");
    assert.strictEqual(received[0].body.planCode, "406");
    assert.strictEqual(received[0].body.phone, "08099999999");
    console.log("  ✓ data: 9MOBILE=6, planCode sent as string, reference returned in data");

    // 13. Data must NOT accept the airtime id for 9MOBILE (the two maps are deliberately separate).
    reset();
    r = await buyData({ network: "4", mobile_number: "0809", plan: 406 });
    assert.strictEqual(r.status, false);
    assert.strictEqual(received.length, 0);
    console.log("  ✓ data: airtime's 9MOBILE id (4) is rejected");

    // 14. Plan/network mismatch from the upstream surfaces as failure with its message.
    reset(json(400, { success: false, code: "PLAN_NOT_FOUND", message: 'Plan "157" belongs to MTN, not GLO.' }));
    r = await silenceErrors(() => buyData({ network: "2", mobile_number: "0809", plan: 157 }));
    assert.strictEqual(r.status, false);
    assert.ok(r.msg.includes("belongs to MTN"));
    console.log("  ✓ data: PLAN_NOT_FOUND surfaces the upstream message");

    // ================= ELECTRICITY =================
    // 15. Electricity request shape; token returned when the upstream provides one.
    reset(json(200, ok({ service: "ELECTRICITY", transactionId: "AST-E1", token: "1234-5678-9012" })));
    r = await buyElectricity({ meterId: 18, meterNumber: "04012345678", meterType: "PREPAID", amount: "2000", extra: "ignored" });
    assert.strictEqual(r.status, true);
    assert.strictEqual(r.token, "1234-5678-9012");
    assert.strictEqual(r.apiResponseId, "AST-E1");
    assert.strictEqual(received[0].url, "/api/v2/electricity");
    assert.deepStrictEqual(
      { ...received[0].body, requestId: "x" },
      { meterId: "18", meterNumber: "04012345678", meterType: "prepaid", amount: 2000, requestId: "x" }
    );
    console.log("  ✓ electricity: exact request shape (string meterId, lowercase type, numeric amount)");

    // 16. No token in the response -> token is null (caller shows a reference instead of a blank).
    reset(json(200, ok({ service: "ELECTRICITY", transactionId: "AST-E2" })));
    r = await buyElectricity({ meterId: 18, meterNumber: "0401", meterType: "prepaid", amount: 1000 });
    assert.strictEqual(r.status, true);
    assert.strictEqual(r.token, null);
    console.log("  ✓ electricity: missing token yields null, purchase still reported successful");

    // ================= METER VALIDATION =================
    reset(json(200, { success: true, name: "JOHN DOE", address: "12 Example St" }));
    let v = await supplierClient.validateMeter({ meterNumber: "0401", meterId: 18, meterType: "prepaid" });
    assert.deepStrictEqual(v, { valid: true, name: "JOHN DOE", address: "12 Example St" });
    assert.strictEqual(received[0].url, "/api/v2/validate/meter");
    assert.strictEqual(received[0].body.meterId, "18");

    reset(json(400, { success: false, code: "INVALID_REQUEST", message: "Meter could not be validated." }));
    v = await supplierClient.validateMeter({ meterNumber: "0", meterId: 18, meterType: "prepaid" });
    assert.strictEqual(v.valid, false);
    assert.strictEqual(v.unavailable, false, "an invalid meter is not an outage");

    reset(json(502, { success: false, code: "SUPPLIER_ERROR" }), json(502, { success: false, code: "SUPPLIER_ERROR" }));
    v = await silenceErrors(() => supplierClient.validateMeter({ meterNumber: "0401", meterId: 18 }));
    assert.strictEqual(v.valid, false);
    assert.strictEqual(v.unavailable, true);
    console.log("  ✓ validateMeter: valid / invalid / outage are distinguished");

    // ================= CONFIG =================
    const savedKey = process.env.ASSALAM_API_KEY;
    delete process.env.ASSALAM_API_KEY;
    reset();
    r = await silenceErrors(() => buyAirtime({ network: "1", mobile_number: "0801", amount: 500 }));
    assert.strictEqual(r.status, false, "missing config must fail safe, not throw");
    assert.strictEqual(received.length, 0);
    process.env.ASSALAM_API_KEY = savedKey;
    console.log("  ✓ missing ASSALAM_API_KEY fails safe without sending anything");

    // Self-call guard: pointing the supplier URL at this same Render service must fail closed.
    process.env.RENDER_EXTERNAL_URL = `http://127.0.0.1:${port}`; // same origin as ASSALAM_API_URL
    reset(json(200, ok()));
    r = await silenceErrors(() => buyAirtime({ network: "1", mobile_number: "0801", amount: 500 }));
    assert.strictEqual(r.status, false, "a self-referencing supplier URL must be refused");
    assert.strictEqual(received.length, 0, "no request may be sent when it would loop");
    v = await silenceErrors(() => supplierClient.validateMeter({ meterNumber: "0401", meterId: 18 }));
    assert.strictEqual(v.unavailable, true);
    process.env.RENDER_EXTERNAL_URL = "https://some-other-service.onrender.com"; // different origin: fine
    reset(json(200, ok()));
    r = await buyAirtime({ network: "1", mobile_number: "0801", amount: 500 });
    assert.strictEqual(r.status, true);
    delete process.env.RENDER_EXTERNAL_URL;
    console.log("  ✓ self-call guard: same-origin supplier URL refused with zero requests sent");

    // ================= WEBHOOK =================
    const SECRET = "whsec_test_secret";
    const db = { txns: [], txnUpdates: [], userUpdates: [], refundReceipts: [], findCalls: [] };
    const resetDb = (txns) => {
      db.txns = txns;
      db.txnUpdates.length = db.userUpdates.length = db.refundReceipts.length = db.findCalls.length = 0;
    };
    stubModule("Models/transactionModel.js", {
      findOne: async (q) => {
        db.findCalls.push(q);
        return db.txns.find((t) => Object.entries(q).every(([k, val]) => t[k] === val)) || null;
      },
      updateOne: async (filter, update) => db.txnUpdates.push({ filter, update }),
    });
    stubModule("Models/usersModel.js", {
      findOne: async () => ({ balance: 5000, webhookUrl: "" }),
      updateOne: async (filter, update) => db.userUpdates.push({ filter, update }),
    });
    stubModule("Controllers/TransactionReceipt/index.js", {
      REFUND_RECEIPT: async (arg) => db.refundReceipts.push(arg),
    });
    stubModule("Controllers/generateReceipt.js", async () => {});
    const { assalamWebhook, dataReloadedWebhook } = load("../Controllers/webhooks");

    const sign = (body, secret = SECRET) =>
      crypto.createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");
    const call = async (handler, body, headers = {}) => {
      const res = { code: null, sendStatus(c) { this.code = c; return this; } };
      await handler({ body, headers }, res);
      return res.code;
    };
    const txn = (over = {}) => ({
      trans_Id: "T1", trans_By: "U1", trans_Status: "success",
      trans_amount: 990, phone_number: "08012345678", apiResponseId: "AST-W1", ...over,
    });
    process.env.ASSALAM_WEBHOOK_SECRET = SECRET;
    const failedBody = { event: "transaction.failed", transactionId: "AST-W1", requestId: "SPP-1", service: "AIRTIME", status: "FAILED", amount: 1000 };
    const silence = console.log;
    console.log = () => {};
    try {
      // 17. Unsigned / wrongly signed / unconfigured requests can never move money.
      resetDb([txn()]);
      assert.strictEqual(await call(assalamWebhook, failedBody, {}), 401);
      assert.strictEqual(await call(assalamWebhook, failedBody, { "x-assalam-signature": sign(failedBody, "wrong") }), 401);
      assert.strictEqual(await call(assalamWebhook, failedBody, { "x-assalam-signature": "short" }), 401);
      delete process.env.ASSALAM_WEBHOOK_SECRET;
      assert.strictEqual(await call(assalamWebhook, failedBody, { "x-assalam-signature": sign(failedBody) }), 401, "no secret configured must fail closed");
      process.env.ASSALAM_WEBHOOK_SECRET = SECRET;
      assert.strictEqual(db.findCalls.length, 0);
      assert.strictEqual(db.userUpdates.length, 0);

      // 18. Valid FAILED webhook refunds exactly once.
      resetDb([txn()]);
      assert.strictEqual(await call(assalamWebhook, failedBody, { "x-assalam-signature": sign(failedBody) }), 200);
      assert.deepStrictEqual(db.findCalls[0], { apiResponseId: "AST-W1" });
      assert.strictEqual(db.userUpdates.length, 1);
      assert.deepStrictEqual(db.userUpdates[0].update, { $inc: { balance: 990 } });
      assert.strictEqual(db.txnUpdates[0].update.$set.trans_Status, "refunded");
      assert.strictEqual(db.refundReceipts.length, 1);

      // ...and a replay of the same webhook cannot refund twice.
      db.txns[0].trans_Status = "refunded";
      await call(assalamWebhook, failedBody, { "x-assalam-signature": sign(failedBody) });
      assert.strictEqual(db.userUpdates.length, 1, "already-refunded transaction must not be refunded again");

      // 19. Valid SUCCESS webhook confirms without refunding.
      resetDb([txn()]);
      const successBody = { ...failedBody, event: "transaction.success", status: "SUCCESS" };
      assert.strictEqual(await call(assalamWebhook, successBody, { "x-assalam-signature": sign(successBody) }), 200);
      assert.strictEqual(db.userUpdates.length, 0);
      assert.strictEqual(db.txnUpdates[0].update.$set.trans_Status, "success");

      // 20. Unknown transaction, pending event and test event do nothing.
      resetDb([txn()]);
      const unknown = { ...failedBody, transactionId: "AST-NOPE" };
      assert.strictEqual(await call(assalamWebhook, unknown, { "x-assalam-signature": sign(unknown) }), 200);
      const pending = { ...failedBody, event: "transaction.pending", status: "PENDING" };
      await call(assalamWebhook, pending, { "x-assalam-signature": sign(pending) });
      const test = { event: "webhook.test", message: "hi", sentAt: "now" };
      assert.strictEqual(await call(assalamWebhook, test, { "x-assalam-signature": sign(test) }), 200);
      assert.strictEqual(db.userUpdates.length, 0);
      assert.strictEqual(db.txnUpdates.length, 0);

      // 21. Legacy handler: an empty reference must not query (could match unrelated rows).
      resetDb([txn({ apiResponseId: "" })]);
      await call(dataReloadedWebhook, { refund: true });
      await call(dataReloadedWebhook, { ident: "", refund: true });
      assert.strictEqual(db.findCalls.length, 0);
      assert.strictEqual(db.userUpdates.length, 0);

      // 22. Legacy handler still settles by phone + reference as before.
      resetDb([txn({ apiResponseId: "OLD-1" })]);
      await call(dataReloadedWebhook, { mobile_number: "08012345678", ident: "OLD-1", refund: true, api_response: "x" });
      assert.deepStrictEqual(db.findCalls[0], { apiResponseId: "OLD-1", phone_number: "08012345678" });
      assert.strictEqual(db.userUpdates.length, 1);
    } finally {
      console.log = silence;
    }
    console.log("  ✓ webhook: unsigned/forged/unconfigured rejected; FAILED refunds once; SUCCESS confirms;");
    console.log("    unknown/pending/test events ignored; legacy handler kept safe");
  } finally {
    server.closeAllConnections && server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    delete process.env.ASSALAM_WEBHOOK_SECRET;
  }
};
