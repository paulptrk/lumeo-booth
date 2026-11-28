// needs the docker db running. times are far in the future and every sweep and
// claim is limited to this file's bookings, so it doesn't touch other data and a
// worker running against the same db leaves these alone

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../../src/db/pool.js";
import * as service from "../../src/services/bookingService.js";
import { expireHolds, processOutbox } from "../../src/services/paymentWorker.js";
import { createPaymentProvider, ProviderError } from "../../src/gateways/paymentProvider.js";
import { createMockProvider, SCHEMA } from "../../src/mockProvider/app.js";
import { OutboxRepository } from "../../src/repositories/outboxRepository.js";
import { loadPaymentConfig } from "../../src/config.js";

const start = new Date("2090-06-01T12:00:00Z");
const after_ = (minutes) => new Date(start.getTime() + minutes * 60_000);
const run = Date.now();
const config = loadPaymentConfig({});
const noSleep = async () => {};
let ana, n = 0, day = 0;

before(async () => {
  await pool.query(SCHEMA);
  const { rows } = await pool.query(
    "INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id",
    [`worker-${run}@test.com`]
  );
  ana = { id: rows[0].id, role: "customer" };
});

after(async () => {
  await pool.query("DELETE FROM idempotency_keys WHERE customer_id = $1", [ana.id]);
  await pool.query("DELETE FROM bookings WHERE customer_id = $1", [ana.id]);
  await pool.query("DELETE FROM users WHERE id = $1", [ana.id]);
  await pool.end();
});

const input = (eventDate) => ({
  boothId: "booth_dslr_01",
  backdropId: "backdrop_pillowcase_blue",
  eventDate,
  package: "digital_only",
});

// a new booking made at `start`, on its own date
async function book() {
  const eventDate = `2097-01-${String(++day).padStart(2, "0")}`;
  const { booking } = await service.createBooking(ana, input(eventDate), `worker-${run}-${n++}`, start);
  return booking;
}

// runs one round of the worker for these bookings, with the clock at `at`
const work = (provider, at, bookings, extra = {}) =>
  processOutbox({
    provider,
    config,
    clock: () => at,
    sleep: noSleep,
    bookingIds: bookings.map((b) => b.id),
    ...extra,
  });

async function paymentsOf(booking) {
  const { rows } = await pool.query(
    `SELECT p.id, p.kind, p.status, p.idempotency_key, p.amount_cents,
            o.status AS job_status, o.attempts, o.last_error
     FROM payments p JOIN outbox o ON o.payment_id = p.id
     WHERE p.booking_id = $1 ORDER BY p.id`,
    [booking.id]
  );
  return rows;
}

const reload = (booking) => service.getBooking(ana, booking.id);

// behaves like the real provider: one result per key, however many calls.
// `fail` is a list of what the next calls do instead of answering:
// "lost" does the work and then loses the answer, "down" does nothing
function fakeProvider({ fail = [], decline = false, onCharge } = {}) {
  const done = new Map();
  const calls = [];
  const handle = (kind) => async (request) => {
    calls.push({ kind, ...request });
    const mode = fail.shift();
    if (mode === "down") throw new ProviderError("503", { transient: true, status: 503 });
    if (mode === "rejected") throw new ProviderError("400", { transient: false, status: 400 });
    if (kind === "charge" && onCharge) await onCharge();
    if (!done.has(request.idempotencyKey)) {
      const status = kind === "charge" && decline ? "declined" : "succeeded";
      done.set(request.idempotencyKey, { id: `${kind}_${done.size + 1}`, kind, status });
    }
    if (mode === "lost") throw new ProviderError("connection reset", { transient: true });
    return done.get(request.idempotencyKey);
  };
  return { done, calls, charge: handle("charge"), refund: handle("refund") };
}

test("a booking queues exactly one deposit charge, and a replay doesn't add another", async () => {
  const key = `worker-${run}-replay`;
  const { booking } = await service.createBooking(ana, input("2097-02-01"), key, start);
  await service.createBooking(ana, input("2097-02-01"), key, start);

  const rows = await paymentsOf(booking);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0].kind, rows[0].status, rows[0].job_status, rows[0].amount_cents],
    ["charge", "pending", "pending", 15000]
  );
  assert.match(rows[0].idempotency_key, new RegExp(`^charge-booking-${booking.id}-[0-9a-f-]{36}$`));
  assert.equal(new Date(booking.holdExpiresAt).toISOString(), after_(15).toISOString());
});

test("a booking that loses the date queues no charge", async () => {
  const booking = await book();
  await assert.rejects(service.createBooking(ana, input(booking.eventDate), `worker-${run}-${n++}`, start));
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE b.customer_id = $1 AND b.event_date = $2",
    [ana.id, booking.eventDate]
  );
  assert.equal(rows[0].n, 1);
});

test("a successful charge confirms the booking", async () => {
  const booking = await book();
  const provider = fakeProvider();
  assert.equal(await work(provider, after_(1), [booking]), 1);

  assert.equal((await reload(booking)).status, "confirmed");
  const [charge] = await paymentsOf(booking);
  assert.deepEqual([charge.status, charge.job_status], ["succeeded", "done"]);
  // nothing left to do
  assert.equal(await work(provider, after_(60), [booking]), 0);
  assert.equal(provider.calls.length, 1);
});

test("a lost answer is retried in the same round with the same key", async () => {
  const booking = await book();
  const provider = fakeProvider({ fail: ["lost"] });
  await work(provider, after_(1), [booking]);

  assert.equal((await reload(booking)).status, "confirmed");
  assert.equal(provider.calls.length, 2);
  assert.equal(new Set(provider.calls.map((c) => c.idempotencyKey)).size, 1);
  assert.equal(provider.done.size, 1);
});

test("when every try fails the job waits with backoff, then a later round finishes it", async () => {
  const booking = await book();
  const provider = fakeProvider({ fail: ["down", "down", "down"] });
  await work(provider, after_(1), [booking]);

  let [charge] = await paymentsOf(booking);
  assert.deepEqual([charge.status, charge.job_status, charge.attempts], ["pending", "pending", 1]);
  assert.match(charge.last_error, /503/);
  // not due yet
  assert.equal(await work(provider, after_(1), [booking]), 0);

  assert.equal(await work(provider, after_(2), [booking]), 1);
  [charge] = await paymentsOf(booking);
  assert.deepEqual([charge.status, charge.job_status, charge.attempts], ["succeeded", "done", 2]);
  assert.equal((await reload(booking)).status, "confirmed");
});

test("transient failures never give up, so a charge with an unknown result is still refunded", async () => {
  const booking = await book();
  // the charge goes through the first time, and the answer never arrives for a long time
  const provider = fakeProvider({ fail: ["lost", ...Array(35).fill("down")] });
  for (let round = 0; round < 12; round++) await work(provider, after_(1 + round * 6), [booking]);

  let [charge] = await paymentsOf(booking);
  assert.deepEqual([charge.job_status, charge.attempts], ["pending", 12]);
  await expireHolds(after_(80), { bookingIds: [booking.id] });

  await work(provider, after_(90), [booking]);
  await work(provider, after_(91), [booking]);

  const rows = await paymentsOf(booking);
  assert.deepEqual(rows.map((p) => [p.kind, p.status]), [["charge", "succeeded"], ["refund", "succeeded"]]);
  assert.equal([...provider.done.values()].filter((o) => o.kind === "charge").length, 1);
  assert.equal((await reload(booking)).cancellationReason, "hold_expired");
});

test("paid after the hold expired: the booking stays cancelled and the money is refunded", async () => {
  const booking = await book();
  const provider = fakeProvider({ fail: ["down", "down", "down"] });
  await work(provider, after_(1), [booking]);
  // no sweep has run: the worker still has to notice the hold ran out
  await work(provider, after_(20), [booking]);

  const cancelled = await reload(booking);
  assert.deepEqual([cancelled.status, cancelled.cancellationReason], ["cancelled", "hold_expired"]);
  let rows = await paymentsOf(booking);
  assert.deepEqual(rows.map((p) => [p.kind, p.status]), [["charge", "succeeded"], ["refund", "pending"]]);

  await work(provider, after_(21), [booking]);
  rows = await paymentsOf(booking);
  assert.deepEqual([rows[1].status, rows[1].job_status], ["succeeded", "done"]);
  const refund = provider.calls.at(-1);
  assert.equal(refund.kind, "refund");
  assert.equal(refund.idempotencyKey, `refund-of-${rows[0].idempotency_key}`);
  assert.equal(refund.chargeId, provider.done.get(rows[0].idempotency_key).id);
});

test("a charge never sent for an expired booking is voided, not charged", async () => {
  const booking = await book();
  const provider = fakeProvider();
  await work(provider, after_(20), [booking]);

  assert.equal(provider.calls.length, 0);
  const rows = await paymentsOf(booking);
  assert.deepEqual(rows.map((p) => [p.status, p.job_status]), [["voided", "done"]]);
  assert.equal((await reload(booking)).cancellationReason, "hold_expired");
});

test("a cancel while the charge is in flight ends in a refund", async () => {
  const booking = await book();
  const provider = fakeProvider({ onCharge: () => service.cancelBooking(ana, booking.id, after_(1)) });
  await work(provider, after_(1), [booking]);

  assert.equal((await reload(booking)).cancellationReason, "customer");
  assert.deepEqual((await paymentsOf(booking)).map((p) => p.kind), ["charge", "refund"]);
});

test("a declined card cancels the booking and frees the date", async () => {
  const booking = await book();
  await work(fakeProvider({ decline: true }), after_(1), [booking]);

  assert.equal((await reload(booking)).cancellationReason, "payment_declined");
  assert.deepEqual((await paymentsOf(booking)).map((p) => [p.status, p.job_status]), [["declined", "done"]]);
  const free = await service.getBoothAvailability("booth_dslr_01", booking.eventDate);
  assert.equal(free.available, true);
});

test("a request the provider rejects is marked dead without more retries", async () => {
  const booking = await book();
  const provider = fakeProvider({ fail: ["rejected"] });
  await work(provider, after_(1), [booking]);

  assert.deepEqual((await paymentsOf(booking)).map((p) => [p.status, p.job_status]), [["pending", "dead"]]);
  assert.equal(await work(provider, after_(60), [booking]), 0);
  assert.equal(provider.calls.length, 1);
});

test("two workers at once: each job is sent by only one of them", async () => {
  const bookings = [];
  for (let i = 0; i < 6; i++) bookings.push(await book());
  const provider = fakeProvider();
  const claimed = await Promise.all([work(provider, after_(1), bookings), work(provider, after_(1), bookings)]);

  assert.equal(claimed[0] + claimed[1], 6);
  assert.equal(provider.calls.length, 6);
  assert.equal(new Set(provider.calls.map((c) => c.idempotencyKey)).size, 6);
});

test("a job claimed by a worker that died comes back when its lease runs out", async () => {
  const booking = await book();
  const outbox = new OutboxRepository(pool);
  const claim = (at) => outbox.claim(at, config.leaseMs, { bookingIds: [booking.id] });

  assert.equal((await claim(after_(1))).length, 1);
  assert.equal((await claim(new Date(after_(1).getTime() + config.leaseMs - 1))).length, 0);
  const [again] = await claim(new Date(after_(1).getTime() + config.leaseMs));
  assert.equal(again.attempts, 2);
});

test("the expiry sweep cancels only unpaid bookings past their hold, and frees the date", async () => {
  const unpaid = await book();
  const paid = await book();
  await work(fakeProvider(), after_(1), [paid]);
  const ids = [unpaid.id, paid.id];

  assert.deepEqual(await expireHolds(after_(14), { bookingIds: ids }), []);
  assert.deepEqual(await expireHolds(after_(15), { bookingIds: ids }), [unpaid.id]);
  assert.equal((await reload(paid)).status, "confirmed");

  const { booking: rebooked } = await service.createBooking(ana, input(unpaid.eventDate), `worker-${run}-${n++}`, after_(16));
  assert.equal(rebooked.status, "pending_payment");
});

test("the database refuses a second deposit charge for a booking", async () => {
  const booking = await book();
  await assert.rejects(
    pool.query(
      "INSERT INTO payments (booking_id, kind, amount_cents, idempotency_key) VALUES ($1, 'charge', 15000, $2)",
      [booking.id, `another-${run}`]
    ),
    { constraint: "payments_one_charge_per_booking" }
  );
});

test("the mock refuses a key that comes back with different details", async () => {
  const server = createMockProvider({
    db: pool,
    settings: { failRate: 0, timeoutRate: 0, declineRate: 0, latencyMs: 0 },
  }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const provider = createPaymentProvider(`http://localhost:${server.address().port}`);
  const request = { idempotencyKey: `reuse-${run}`, amountCents: 15000, reference: "1" };
  try {
    const first = await provider.charge(request);
    assert.equal((await provider.charge(request)).id, first.id);
    for (const changed of [{ amountCents: 1 }, { reference: "2" }]) {
      await assert.rejects(provider.charge({ ...request, ...changed }), { status: 422, transient: false });
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await pool.query("DELETE FROM mockpay_operations WHERE idempotency_key = $1", [request.idempotencyKey]);
  }
});

// the real client against the real mock over http: a real timeout
test("a real timeout after the provider charged: the retry doesn't charge twice", async () => {
  const mock = createMockProvider({
    db: pool,
    settings: { failRate: 0, timeoutRate: 1, declineRate: 0, latencyMs: 0 },
    hangMs: 1500,
  });
  const server = mock.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const provider = createPaymentProvider(`http://localhost:${server.address().port}`);
  const booking = await book();
  const key = (await paymentsOf(booking))[0].idempotency_key;
  const impatient = { ...config, call: { ...config.call, attempts: 2, timeoutMs: 250 } };

  try {
    await work(provider, after_(1), [booking], { config: impatient });
    let [charge] = await paymentsOf(booking);
    assert.equal(charge.status, "pending");
    assert.match(charge.last_error, /no answer within 250 ms/);

    await provider.setControl({ failRate: 0, timeoutRate: 0, declineRate: 0, latencyMs: 0 });
    await work(provider, after_(2), [booking], { config: impatient });
    [charge] = await paymentsOf(booking);
    assert.equal(charge.status, "succeeded");

    const operations = (await provider.listOperations()).filter((o) => o.idempotencyKey === key);
    assert.equal(operations.length, 1);
    assert.equal(operations[0].calls, 3);
  } finally {
    server.closeAllConnections();
    server.close();
    // let the mock's delayed answers finish before the pool closes
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await pool.query("DELETE FROM mockpay_operations WHERE idempotency_key = $1", [key]);
  }
});
