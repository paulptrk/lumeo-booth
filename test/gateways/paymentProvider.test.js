// no db. a tiny local http server plays the provider, to check which failures
// the client says are worth retrying

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPaymentProvider } from "../../src/gateways/paymentProvider.js";

let server, provider, reply, seen;

before(async () => {
  server = http.createServer((req, res) => {
    seen = { method: req.method, url: req.url, key: req.headers["idempotency-key"] };
    reply(req, res);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  provider = createPaymentProvider(`http://localhost:${server.address().port}`);
});

after(() => server.close());

const answer = (status, body) => (req, res) => res.writeHead(status).end(body);
const charge = () => provider.charge({ idempotencyKey: "charge-booking-1", amountCents: 100, reference: "1" });

test("a charge sends the idempotency key and gives back the answer", async () => {
  reply = answer(201, '{"id":"ch_1","status":"succeeded"}');
  assert.deepEqual(await charge(), { id: "ch_1", status: "succeeded" });
  assert.deepEqual(seen, { method: "POST", url: "/charges", key: "charge-booking-1" });
});

test("5xx, 408 and 429 are transient, even with a body that isn't json", async () => {
  for (const status of [500, 502, 503, 408, 429]) {
    reply = answer(status, "<html>bad gateway</html>");
    await assert.rejects(charge(), (err) => err.transient === true && err.status === status, `${status}`);
  }
});

test("setup errors (bad credentials, wrong url) are retried too", async () => {
  for (const status of [401, 403, 404]) {
    reply = answer(status, '{"error":"nope"}');
    await assert.rejects(charge(), (err) => err.transient === true && err.status === status, `${status}`);
  }
});

test("other 4xx are permanent", async () => {
  for (const status of [400, 409, 422]) {
    reply = answer(status, '{"error":"bad request"}');
    await assert.rejects(charge(), (err) => err.transient === false, `${status}`);
  }
});

test("an unreadable success or a dropped connection is transient", async () => {
  reply = answer(200, "not json");
  await assert.rejects(charge(), (err) => err.transient === true);
  // the connection dies halfway through the answer
  reply = (req, res) => {
    res.writeHead(200, { "Content-Length": "100" });
    res.write("{", () => res.destroy());
  };
  await assert.rejects(charge(), (err) => err.transient === true);
});
