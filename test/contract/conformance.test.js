// checks the running service against openapi.yaml. every response (status,
// content type, headers and body) is validated against what the spec says
// that operation returns, so the spec and the code can't drift apart.
// needs the docker db running. creates its own users and deletes them at the end.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { createApp, apiRouters } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { pool } from "../../src/db/pool.js";
import { startDraining, stopDraining } from "../../src/lifecycle.js";
import * as bookingService from "../../src/services/bookingService.js";
import { createMockProvider, SCHEMA } from "../../src/mockProvider/app.js";
import docsRouter, { spec } from "../../src/routes/docs.js";
import uiRouter from "../../src/routes/ui.js";

// --- spec helpers -----------------------------------------------------------

// a copy of the spec made once for checking responses:
// - each "#/..." ref becomes "spec#/...", because ajv resolves a ref against the
//   schema being compiled, not against the whole spec (registered below as "spec")
// - every object schema rejects properties the spec doesn't list, so a leaked
//   field (a stack trace, a password hash) fails. only the test is this strict:
//   the published spec stays open, so adding a field later isn't a breaking change
function forAjv(node) {
  if (Array.isArray(node)) return node.map(forAjv);
  if (node === null || typeof node !== "object") return node;
  const copy = {};
  for (const [key, value] of Object.entries(node)) copy[key] = key === "$ref" ? `spec${value}` : forAjv(value);
  if (copy.type === "object" && copy.properties && !("additionalProperties" in copy)) copy.additionalProperties = false;
  return copy;
}
const checked = forAjv(spec);

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(checked, "spec");

// follows { $ref: "spec#/components/..." } to the object it points at
function deref(node) {
  while (node?.$ref) node = node.$ref.slice("spec#/".length).split("/").reduce((obj, key) => obj[key], checked);
  return node;
}

// "/bookings/{id}/cancel" -> the operation object, or undefined
function operation(method, specPathName) {
  return checked.paths[specPathName]?.[method.toLowerCase()];
}

// --- the call + check -------------------------------------------------------

let baseUrl;
let keyCount = 0;

// sends a real http request, then checks the response against the spec.
// returns { status, body, headers } so a test can also check the values.
// a POST gets a fresh Idempotency-Key like a real client's new attempt, unless the
// test passes its own (or null to send none)
async function call(method, specPathName, { path: urlPath = specPathName, user, body, raw, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (method === "POST" && !("Idempotency-Key" in headers)) {
    init.headers["Idempotency-Key"] = `contract-${run}-auto-${keyCount++}`;
  }
  for (const [name, value] of Object.entries(init.headers)) if (value === null) delete init.headers[name];
  if (user) init.headers.Authorization = `Bearer ${tokenFor(user)}`;
  if (raw !== undefined || body !== undefined) {
    init.headers["Content-Type"] ??= "application/json";
    init.body = raw ?? JSON.stringify(body);
  }

  const res = await fetch(baseUrl + urlPath, init);
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  const label = `${method} ${specPathName} -> ${res.status}`;

  const op = operation(method, specPathName);
  assert.ok(op, `${label}: operation is not in the spec`);

  const response = deref(op.responses[String(res.status)]);
  assert.ok(response, `${label}: status ${res.status} is not documented in the spec`);

  const mediaType = response.content?.["application/json"];
  if (mediaType) {
    assert.match(res.headers.get("content-type") ?? "", /application\/json/, `${label}: content type`);
    const validate = ajv.compile(mediaType.schema); // ajv caches by schema object
    assert.ok(validate(json), `${label}: body does not match the spec: ${JSON.stringify(validate.errors)}\nbody: ${text}`);
  }

  for (const [name, ref] of Object.entries(response.headers ?? {})) {
    const header = deref(ref);
    const value = res.headers.get(name);
    if (value === null && !header.required) continue;
    assert.ok(value !== null, `${label}: documented header ${name} is missing`);
    const validate = ajv.compile(header.schema);
    assert.ok(validate(value), `${label}: header ${name}="${value}" does not match the spec`);
  }

  return { status: res.status, body: json, headers: res.headers };
}

// --- test data --------------------------------------------------------------

const run = Date.now();
let server, ana, kim, staff;

async function makeUser(name, role = "customer") {
  const { rows } = await pool.query(
    "INSERT INTO users (email, password_hash, role) VALUES ($1, 'x', $2) RETURNING id",
    [`${name}-${run}@contract.test`, role]
  );
  return { id: rows[0].id, role };
}

// signs a token like login does: sub is the user id, role is informational only
function tokenFor(user, claims = {}) {
  return jwt.sign({ sub: String(user.id), role: user.role, ...claims }, loadConfig().jwtSecret, {
    algorithm: "HS256",
    expiresIn: "1h",
  });
}

function newBooking(eventDate, extra = {}) {
  return { boothId: "booth_dslr_01", backdropId: "backdrop_pillowcase_blue", eventDate, package: "digital_only", ...extra };
}

before(async () => {
  ana = await makeUser("ana");
  kim = await makeUser("kim");
  staff = await makeUser("staff", "staff");
  server = createApp().listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.query("DELETE FROM users WHERE email LIKE $1", [`%-${run}@register.contract.test`]);
  const ids = [ana.id, kim.id, staff.id];
  await pool.query("DELETE FROM idempotency_keys WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM bookings WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM users WHERE id = ANY($1)", [ids]);
  await pool.end();
});

// --- the spec describes exactly the routes that exist -----------------------

// turns express's "/:id/cancel" into the spec's "/{id}/cancel"
function routesOf(router, prefix) {
  return router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) =>
      Object.keys(layer.route.methods).map((method) => {
        const p = (prefix + layer.route.path).replace(/:(\w+)/g, "{$1}").replace(/\/+/g, "/").replace(/(.)\/$/, "$1");
        return `${method.toUpperCase()} ${p}`;
      })
    );
}

test("the app mounts only the docs router and the routers listed in apiRouters", () => {
  // a router mounted any other way would skip the route check below
  const app = createApp();
  const mounted = app.router.stack.filter((layer) => Array.isArray(layer.handle.stack)).map((layer) => layer.handle);
  assert.deepEqual(mounted, [docsRouter, uiRouter, ...apiRouters.map((r) => r.router)]);
  assert.equal(app.router.stack.filter((layer) => layer.route).length, 0, "routes defined directly on the app");
});

test("every route in the code is in the spec, and every operation in the spec has a route", () => {
  const inCode = apiRouters.flatMap(({ prefix, router }) => routesOf(router, prefix)).sort();
  const inSpec = Object.entries(spec.paths)
    .flatMap(([p, ops]) => Object.keys(ops).map((method) => `${method.toUpperCase()} ${p}`))
    .sort();
  assert.deepEqual(inSpec, inCode);
});

// --- public endpoints -------------------------------------------------------

test("GET /health", async () => {
  const { body } = await call("GET", "/health");
  assert.deepEqual(body, { status: "ok", db: "up" });
});

test("GET /health/live and /health/ready", async () => {
  const live = await call("GET", "/health/live");
  assert.equal(live.status, 200);
  assert.deepEqual(live.body, { status: "alive" });

  const ready = await call("GET", "/health/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.body, { status: "ready" });
});

test("while draining, readiness and /health say 503 but liveness stays 200", async () => {
  startDraining();
  try {
    const ready = await call("GET", "/health/ready");
    assert.equal(ready.status, 503);
    assert.deepEqual(ready.body, { status: "draining" });

    const old = await call("GET", "/health");
    assert.equal(old.status, 503);
    assert.equal(old.body.status, "degraded");

    // still alive: the platform shouldn't restart an instance that's shutting down cleanly
    assert.equal((await call("GET", "/health/live")).status, 200);
  } finally {
    stopDraining();
  }
});

test("GET /booths and /backdrops list active items only", async () => {
  const booths = await call("GET", "/booths");
  assert.ok(booths.body.length > 0 && booths.body.every((b) => b.active));
  const backdrops = await call("GET", "/backdrops");
  assert.ok(backdrops.body.length > 0 && backdrops.body.every((b) => b.active));
});

test("GET /booths/{id}/availability: free, unknown booth, bad date", async () => {
  const free = await call("GET", "/booths/{id}/availability", {
    path: "/booths/booth_dslr_01/availability?date=2094-02-01",
  });
  assert.equal(free.body.available, true);

  await call("GET", "/booths/{id}/availability", { path: "/booths/nope/availability?date=2094-02-01" }); // 404
  await call("GET", "/booths/{id}/availability", { path: "/booths/booth_dslr_01/availability?date=2094-02-31" }); // 422
  await call("GET", "/booths/{id}/availability", { path: "/booths/booth_dslr_01/availability" }); // 422
});

// --- POST /bookings ---------------------------------------------------------

test("POST /bookings: 201, then the date shows as taken", async () => {
  const created = await call("POST", "/bookings", { user: ana, body: newBooking("2094-03-01") });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "pending_payment");
  assert.equal(created.body.cancelledAt, null);

  const taken = await call("GET", "/booths/{id}/availability", {
    path: "/booths/booth_dslr_01/availability?date=2094-03-01",
  });
  assert.equal(taken.body.available, false);
});

test("POST /bookings: with an eventLocation it's stored and returned, without one it's null", async () => {
  const withLocation = await call("POST", "/bookings", {
    user: ana,
    body: newBooking("2094-05-01", { eventLocation: "  Old Port, Montréal  " }),
  });
  assert.equal(withLocation.status, 201);
  assert.equal(withLocation.body.eventLocation, "Old Port, Montréal");

  const fetched = await call("GET", "/bookings/{id}", { path: `/bookings/${withLocation.body.id}`, user: ana });
  assert.equal(fetched.body.eventLocation, "Old Port, Montréal");

  // an old client that doesn't know the field
  const without = await call("POST", "/bookings", { user: ana, body: newBooking("2094-05-02") });
  assert.equal(without.status, 201);
  assert.equal(without.body.eventLocation, null);
});

test("POST /bookings: same date again is 409 booth_unavailable", async () => {
  await call("POST", "/bookings", { user: ana, body: newBooking("2094-03-02") });
  const second = await call("POST", "/bookings", { user: kim, body: newBooking("2094-03-02") });
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, "booth_unavailable");
});

test("POST /bookings: a replay gets the same 201 and body, with the Idempotent-Replayed header", async () => {
  const headers = { "Idempotency-Key": `contract-${run}-a` };
  const first = await call("POST", "/bookings", { user: ana, body: newBooking("2094-03-03"), headers });
  const replay = await call("POST", "/bookings", { user: ana, body: newBooking("2094-03-03"), headers });
  assert.equal(first.status, 201);
  assert.equal(first.headers.get("Idempotent-Replayed"), null);
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("Idempotent-Replayed"), "true");
  assert.deepEqual(replay.body, first.body);
});

test("POST /bookings: a 409 is replayed as the same 409, even after the date frees up", async () => {
  const headers = { "Idempotency-Key": `contract-${run}-c` };
  const { body: anas } = await call("POST", "/bookings", { user: ana, body: newBooking("2094-03-08") });
  const lost = await call("POST", "/bookings", { user: kim, body: newBooking("2094-03-08"), headers });
  assert.equal(lost.status, 409);

  await call("PATCH", "/bookings/{id}/cancel", { path: `/bookings/${anas.id}/cancel`, user: ana });
  const replay = await call("POST", "/bookings", { user: kim, body: newBooking("2094-03-08"), headers });
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.code, "booth_unavailable");
  assert.equal(replay.headers.get("Idempotent-Replayed"), "true");
});

test("POST /bookings: no Idempotency-Key is 422 idempotency_key_required", async () => {
  const res = await call("POST", "/bookings", {
    user: ana,
    body: newBooking("2094-03-09"),
    headers: { "Idempotency-Key": null },
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, "idempotency_key_required");
});

test("POST /bookings: same key with a different body is 422 idempotency_key_reused", async () => {
  const headers = { "Idempotency-Key": `contract-${run}-b` };
  await call("POST", "/bookings", { user: ana, body: newBooking("2094-03-04"), headers });
  const reused = await call("POST", "/bookings", { user: ana, body: newBooking("2094-03-05"), headers });
  assert.equal(reused.status, 422);
  assert.equal(reused.body.error.code, "idempotency_key_reused");
});

test("POST /bookings: validation errors are 422 with the right code", async () => {
  const cases = [
    [newBooking("2094-03-06", { package: "gold" }), "invalid_package"],
    [newBooking("2020-01-01"), "invalid_event_date"],
    [newBooking("2094-02-31"), "invalid_event_date"],
    [newBooking("2094-03-06", { boothId: "nope" }), "booth_not_bookable"],
    [newBooking("2094-03-06", { backdropId: "nope" }), "backdrop_not_available"],
    [newBooking("2094-03-06", { eventLocation: "a".repeat(201) }), "invalid_event_location"],
    [newBooking("2094-03-06", { eventLocation: 42 }), "invalid_event_location"],
    [{}, "booth_not_bookable"],
  ];
  for (const [body, code] of cases) {
    const res = await call("POST", "/bookings", { user: ana, body });
    assert.equal(res.status, 422, code);
    assert.equal(res.body.error.code, code);
  }
});

test("POST /bookings: invalid JSON is 400 invalid_json", async () => {
  const res = await call("POST", "/bookings", { user: ana, raw: "{not json" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "invalid_json");
});

test("POST /bookings: a body over 100 KB is 413 and an unknown charset is 415, never 500", async () => {
  const big = await call("POST", "/bookings", { user: ana, raw: JSON.stringify({ x: "a".repeat(200_000) }) });
  assert.equal(big.status, 413);
  assert.equal(big.body.error.code, "invalid_body");

  const charset = await call("POST", "/bookings", {
    user: ana,
    raw: "{}",
    headers: { "Content-Type": "application/json; charset=latin9" },
  });
  assert.equal(charset.status, 415);
  assert.equal(charset.body.error.code, "invalid_body");
});

test("auth is checked before the body is read: bad JSON with no Authorization header is 401", async () => {
  assert.equal((await call("POST", "/bookings", { raw: "{not json" })).status, 401);
  assert.equal((await call("PATCH", "/bookings/{id}/cancel", { path: "/bookings/1/cancel", raw: "{not json" })).status, 401);
});

test("protected operations: a missing or bad token is 401", async () => {
  const good = tokenFor(ana);
  const bad = [
    undefined,
    "Basic abc",
    "Bearer garbage",
    `Bearer ${good.slice(0, -2)}xx`,
    `Bearer ${tokenFor({ id: 999999999, role: "customer" })}`,
  ];
  for (const header of bad) {
    const res = await call("GET", "/bookings", { headers: header === undefined ? {} : { Authorization: header } });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "unauthenticated");
  }
  assert.equal((await call("POST", "/bookings", { body: newBooking("2094-03-07") })).status, 401);
  assert.equal((await call("GET", "/bookings/{id}", { path: "/bookings/1" })).status, 401);
  assert.equal((await call("PATCH", "/bookings/{id}/cancel", { path: "/bookings/1/cancel" })).status, 401);
});

// the role is never taken from the request: not from a header, not from the token's role claim
test("the role comes from the database: a customer claiming staff is still a customer", async () => {
  const { body: kims } = await call("POST", "/bookings", { user: kim, body: newBooking("2094-04-05") });
  const asStaff = {
    headers: { "X-User-Role": "staff", Authorization: `Bearer ${tokenFor(ana, { role: "staff" })}` },
  };

  const list = await call("GET", "/bookings", asStaff);
  assert.ok(list.body.every((b) => b.customerId === String(ana.id)), "saw other customers' bookings");

  const other = await call("GET", "/bookings/{id}", { ...asStaff, path: `/bookings/${kims.id}` });
  assert.equal(other.status, 403);
  const cancel = await call("PATCH", "/bookings/{id}/cancel", { ...asStaff, path: `/bookings/${kims.id}/cancel` });
  assert.equal(cancel.status, 403);
});

// --- reading and cancelling -------------------------------------------------

test("GET /bookings: customers see their own, staff see everyone's", async () => {
  const mine = await call("POST", "/bookings", { user: ana, body: newBooking("2094-04-01") });
  await call("POST", "/bookings", { user: kim, body: newBooking("2094-04-02") });

  const anaList = await call("GET", "/bookings", { user: ana });
  assert.ok(anaList.body.some((b) => b.id === mine.body.id));
  assert.ok(anaList.body.every((b) => b.customerId === String(ana.id)));

  const staffList = await call("GET", "/bookings", { user: staff });
  const owners = new Set(staffList.body.map((b) => b.customerId));
  assert.ok(owners.has(String(ana.id)) && owners.has(String(kim.id)));
});

test("GET /bookings/{id}: owner and staff 200, another customer 403, bad id 422, missing 404", async () => {
  const { body: booking } = await call("POST", "/bookings", { user: ana, body: newBooking("2094-04-03") });
  const at = (id) => ({ path: `/bookings/${id}` });

  assert.equal((await call("GET", "/bookings/{id}", { ...at(booking.id), user: ana })).status, 200);
  assert.equal((await call("GET", "/bookings/{id}", { ...at(booking.id), user: staff })).status, 200);

  const forbidden = await call("GET", "/bookings/{id}", { ...at(booking.id), user: kim });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, "forbidden");

  const bad = await call("GET", "/bookings/{id}", { ...at("abc"), user: ana });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, "invalid_id");

  const missing = await call("GET", "/bookings/{id}", { ...at("999999999"), user: ana });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "not_found");
});

test("PATCH /bookings/{id}/cancel: owner cancels and the date frees up, twice is fine, others get 403", async () => {
  const { body: booking } = await call("POST", "/bookings", { user: ana, body: newBooking("2094-04-04") });
  const at = (id) => ({ path: `/bookings/${id}/cancel` });

  const forbidden = await call("PATCH", "/bookings/{id}/cancel", { ...at(booking.id), user: kim });
  assert.equal(forbidden.status, 403);

  const cancelled = await call("PATCH", "/bookings/{id}/cancel", { ...at(booking.id), user: ana });
  assert.equal(cancelled.body.status, "cancelled");
  assert.ok(cancelled.body.cancelledAt);

  const again = await call("PATCH", "/bookings/{id}/cancel", { ...at(booking.id), user: ana });
  assert.equal(again.status, 200);

  // the date is free again
  const rebook = await call("POST", "/bookings", { user: kim, body: newBooking("2094-04-04") });
  assert.equal(rebook.status, 201);

  assert.equal((await call("PATCH", "/bookings/{id}/cancel", { ...at("abc"), user: ana })).status, 422);
  assert.equal((await call("PATCH", "/bookings/{id}/cancel", { ...at("999999999"), user: ana })).status, 404);
});

// --- auth -------------------------------------------------------------------

test("POST /auth/register: 201 with a token, and a role in the body is ignored", async () => {
  const email = `new-${run}@register.contract.test`;
  const res = await call("POST", "/auth/register", { body: { email, password: "correct-horse", role: "staff" } });
  assert.equal(res.status, 201);
  assert.deepEqual(Object.keys(res.body), ["token"]);
  assert.equal(jwt.decode(res.body.token).role, "customer");
  const { rows } = await pool.query("SELECT role FROM users WHERE email = $1", [email]);
  assert.equal(rows[0].role, "customer");
});

test("POST /auth/register: the same email again is 409 email_taken", async () => {
  const body = { email: `taken-${run}@register.contract.test`, password: "correct-horse" };
  assert.equal((await call("POST", "/auth/register", { body })).status, 201);
  const res = await call("POST", "/auth/register", { body: { ...body, email: body.email.toUpperCase() } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, "email_taken");
});

test("POST /auth/register: a bad email or password is 422 with the right code", async () => {
  const cases = [
    ["invalid_email", { email: "not-an-email", password: "correct-horse" }],
    ["invalid_email", { password: "correct-horse" }],
    ["invalid_password", { email: `short-${run}@register.contract.test`, password: "short" }],
    ["invalid_password", { email: `short-${run}@register.contract.test` }],
  ];
  for (const [code, body] of cases) {
    const res = await call("POST", "/auth/register", { body });
    assert.equal(res.status, 422, code);
    assert.equal(res.body.error.code, code);
  }
});

test("POST /auth/register: invalid JSON is 400 invalid_json", async () => {
  const res = await call("POST", "/auth/register", { raw: "{not json" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "invalid_json");
});

test("POST /auth/login: 200 with a token for the right password", async () => {
  const body = { email: `login-${run}@register.contract.test`, password: "correct-horse" };
  assert.equal((await call("POST", "/auth/register", { body })).status, 201);
  const res = await call("POST", "/auth/login", { body });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body), ["token"]);
  assert.equal(jwt.decode(res.body.token).role, "customer");
});

test("POST /auth/login: a wrong password and an unknown email are both 401 unauthenticated", async () => {
  const email = `login401-${run}@register.contract.test`;
  assert.equal((await call("POST", "/auth/register", { body: { email, password: "correct-horse" } })).status, 201);
  const wrong = await call("POST", "/auth/login", { body: { email, password: "not-the-password" } });
  const unknown = await call("POST", "/auth/login", { body: { email: `nobody-${run}@register.contract.test`, password: "correct-horse" } });
  for (const res of [wrong, unknown]) {
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "unauthenticated");
  }
  assert.deepEqual(wrong.body, unknown.body);
});

test("POST /auth/login: a missing email or password is 422 with the right code", async () => {
  const cases = [
    ["invalid_email", { password: "correct-horse" }],
    ["invalid_password", { email: `x-${run}@register.contract.test` }],
  ];
  for (const [code, body] of cases) {
    const res = await call("POST", "/auth/login", { body });
    assert.equal(res.status, 422, code);
    assert.equal(res.body.error.code, code);
  }
});

test("POST /auth/login: invalid JSON is 400 invalid_json", async () => {
  const res = await call("POST", "/auth/login", { raw: "{not json" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "invalid_json");
});

// --- admin ------------------------------------------------------------------

const healthy = { failRate: 0, timeoutRate: 0, declineRate: 0, latencyMs: 0 };

// the admin endpoints reach the provider at MOCKPAY_URL. point it at our own mock
async function withMockProvider(fn) {
  await pool.query(SCHEMA);
  const mock = createMockProvider({ db: pool, settings: { ...healthy } }).listen(0);
  await new Promise((resolve) => mock.once("listening", resolve));
  const previous = process.env.MOCKPAY_URL;
  process.env.MOCKPAY_URL = `http://localhost:${mock.address().port}`;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.MOCKPAY_URL;
    else process.env.MOCKPAY_URL = previous;
    mock.closeAllConnections();
    mock.close();
  }
}

test("admin operations: no token is 401 and a customer is 403", async () => {
  const operations = [
    ["GET", "/admin/payments"],
    ["POST", "/admin/outbox/{id}/requeue", { path: "/admin/outbox/1/requeue" }],
    ["GET", "/admin/mock-provider"],
    ["PUT", "/admin/mock-provider"],
  ];
  for (const [method, specPathName, options = {}] of operations) {
    const body = method === "PUT" ? healthy : undefined;
    assert.equal((await call(method, specPathName, { ...options, body })).status, 401);
    const asCustomer = await call(method, specPathName, { ...options, body, user: ana });
    assert.equal(asCustomer.status, 403);
    assert.equal(asCustomer.body.error.code, "forbidden");
  }
});

test("GET /admin/payments and requeue: only a dead job goes back, with the same key", async () => {
  // booked with a far-future clock, so a running worker leaves the job alone
  const later = new Date("2090-01-01T12:00:00Z");
  const { booking } = await bookingService.createBooking(ana, newBooking("2094-07-01"), `contract-${run}-admin`, later);
  const find = async () =>
    (await call("GET", "/admin/payments", { user: staff })).body.find((p) => p.bookingId === booking.id);

  const payment = await find();
  assert.equal(payment.kind, "charge");
  assert.equal(payment.job.status, "pending");

  const requeue = (id) =>
    call("POST", "/admin/outbox/{id}/requeue", { path: `/admin/outbox/${id}/requeue`, user: staff });
  const notDead = await requeue(payment.job.id);
  assert.equal(notDead.status, 409);
  assert.equal(notDead.body.error.code, "outbox_job_not_dead");
  assert.equal((await requeue("999999999")).status, 404);
  assert.equal((await requeue("abc")).status, 422);

  await pool.query("UPDATE outbox SET status = 'dead', attempts = 4, last_error = 'x' WHERE id = $1", [payment.job.id]);
  // unfinished jobs are listed before finished ones, however old they are
  const listed = (await call("GET", "/admin/payments", { user: staff })).body;
  const unfinished = listed.map((p) => p.job?.status === "pending" || p.job?.status === "dead");
  assert.equal(unfinished.lastIndexOf(true), unfinished.filter(Boolean).length - 1);
  const requeued = await requeue(payment.job.id);
  assert.equal(requeued.status, 200);
  // attempts is kept: the worker relies on 1 meaning "never sent"
  assert.deepEqual([requeued.body.status, requeued.body.attempts], ["pending", 4]);
  assert.equal((await find()).idempotencyKey, payment.idempotencyKey);
});

test("GET and PUT /admin/mock-provider: read and set the faults, bad settings are 422", async () => {
  await withMockProvider(async () => {
    const set = await call("PUT", "/admin/mock-provider", { user: staff, body: { ...healthy, failRate: 0.5 } });
    assert.equal(set.status, 200);
    assert.equal(set.body.failRate, 0.5);

    const read = await call("GET", "/admin/mock-provider", { user: staff });
    assert.equal(read.status, 200);
    assert.equal(read.body.settings.failRate, 0.5);

    for (const bad of [{}, { ...healthy, failRate: 2 }, { ...healthy, latencyMs: "5" }]) {
      const res = await call("PUT", "/admin/mock-provider", { user: staff, body: bad });
      assert.equal(res.status, 422);
      assert.equal(res.body.error.code, "invalid_provider_settings");
    }
    assert.equal((await call("PUT", "/admin/mock-provider", { user: staff, raw: "{not json" })).status, 400);
  });
});

test("/admin/mock-provider: a provider that doesn't answer is 502", async () => {
  const previous = process.env.MOCKPAY_URL;
  process.env.MOCKPAY_URL = "http://127.0.0.1:1";
  try {
    const res = await call("GET", "/admin/mock-provider", { user: staff });
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "payment_provider_unavailable");
    assert.equal((await call("PUT", "/admin/mock-provider", { user: staff, body: healthy })).status, 502);
  } finally {
    if (previous === undefined) delete process.env.MOCKPAY_URL;
    else process.env.MOCKPAY_URL = previous;
  }
});

test("every response has an X-Request-Id: a valid one from the caller is echoed, an error response has one too", async () => {
  const echoed = await call("GET", "/booths", { headers: { "X-Request-Id": `contract-${run}` } });
  assert.equal(echoed.headers.get("X-Request-Id"), `contract-${run}`);
  const missing = await call("GET", "/bookings/{id}", { path: "/bookings/1" });
  assert.equal(missing.status, 401);
  assert.ok(missing.headers.get("X-Request-Id"));
});
