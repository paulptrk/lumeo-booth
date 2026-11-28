// needs the docker db running. these go through real transactions, so the
// test users and their bookings are deleted at the end.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { pool } from "../../src/db/pool.js";
import * as service from "../../src/services/bookingService.js";
import {
  BoothUnavailable,
  Forbidden,
  NotFound,
  InvalidId,
  InvalidEventDate,
  IdempotencyKeyRequired,
  IdempotencyKeyReused,
} from "../../src/domain/errors.js";

// far in the future on purpose: the deposit jobs these tests create aren't due
// until then, so a payment worker running against the same db leaves them alone
const now = new Date("2090-11-10T12:00:00Z");
const run = Date.now();
let ana, kim, staff;

async function makeUser(name, role = "customer") {
  const { rows } = await pool.query(
    "INSERT INTO users (email, password_hash, role) VALUES ($1, 'x', $2) RETURNING id",
    [`${name}-${run}@test.com`, role]
  );
  return { id: rows[0].id, role };
}

// a fresh key per call, like a client making a new attempt
let n = 0;
const key = () => `svc-${run}-${n++}`;

function input(eventDate) {
  return { boothId: "booth_dslr_01", backdropId: "backdrop_pillowcase_blue", eventDate, package: "digital_only" };
}

before(async () => {
  ana = await makeUser("ana");
  kim = await makeUser("kim");
  staff = await makeUser("staff", "staff");
});

after(async () => {
  const ids = [ana.id, kim.id, staff.id];
  await pool.query("DELETE FROM idempotency_keys WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM bookings WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM users WHERE id = ANY($1)", [ids]);
  await pool.end();
});

test("create then the same booth and date again is BoothUnavailable", async () => {
  const { booking } = await service.createBooking(ana, input("2098-01-01"), key(), now);
  assert.equal(booking.status, "pending_payment");
  await assert.rejects(service.createBooking(kim, input("2098-01-01"), key(), now), BoothUnavailable);
});

test("same idempotency key twice gives back the same booking", async () => {
  const first = await service.createBooking(ana, input("2098-01-02"), `key-1-${run}`, now);
  const second = await service.createBooking(ana, input("2098-01-02"), `key-1-${run}`, now);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.booking.id, first.booking.id);
});

test("same key with a different body is rejected", async () => {
  await service.createBooking(ana, input("2098-01-03"), `key-2-${run}`, now);
  await assert.rejects(service.createBooking(ana, input("2098-01-04"), `key-2-${run}`, now), IdempotencyKeyReused);
});

test("double click: same key sent 5 times at once makes one booking", async () => {
  const results = await Promise.all(
    Array.from({ length: 5 }, () => service.createBooking(kim, input("2098-01-05"), `key-3-${run}`, now))
  );
  const ids = new Set(results.map((r) => r.booking.id));
  assert.equal(ids.size, 1);
  assert.equal(results.filter((r) => !r.replayed).length, 1);
});

test("no idempotency key is rejected", async () => {
  await assert.rejects(service.createBooking(ana, input("2098-01-06"), undefined, now), IdempotencyKeyRequired);
  await assert.rejects(service.createBooking(ana, input("2098-01-06"), "", now), IdempotencyKeyRequired);
});

test("a 409 is saved with the key and replayed, even after the date frees up", async () => {
  const { booking } = await service.createBooking(ana, input("2098-01-07"), key(), now);
  const k = `key-4-${run}`;
  await assert.rejects(service.createBooking(kim, input("2098-01-07"), k, now), BoothUnavailable);

  await service.cancelBooking(ana, booking.id, now);
  // same attempt, so same answer: still a 409, not a new booking
  await assert.rejects(service.createBooking(kim, input("2098-01-07"), k, now), (err) => {
    assert.equal(err.code, "booth_unavailable");
    assert.equal(err.replayed, true);
    return true;
  });
  assert.equal((await service.getBoothAvailability("booth_dslr_01", "2098-01-07")).available, true);
});

test("a validation error is replayed too", async () => {
  const k = `key-5-${run}`;
  await assert.rejects(service.createBooking(ana, input("2020-01-01"), k, now), InvalidEventDate);
  await assert.rejects(service.createBooking(ana, input("2020-01-01"), k, now), (err) => {
    assert.equal(err.code, "invalid_event_date");
    assert.equal(err.replayed, true);
    return true;
  });
});

// eventLocation was added later, so a client that doesn't send it must see no change

test("a booking with a location returns it, trimmed", async () => {
  const { booking } = await service.createBooking(ana, { ...input("2098-04-01"), eventLocation: " Old Port " }, key(), now);
  assert.equal(booking.eventLocation, "Old Port");
  assert.equal((await service.getBooking(ana, booking.id)).eventLocation, "Old Port");
});

test("a booking without a location (old client) gets null", async () => {
  const { booking } = await service.createBooking(ana, input("2098-04-02"), key(), now);
  assert.equal(booking.eventLocation, null);
});

test("same key with a different location is rejected", async () => {
  const k = `key-6-${run}`;
  await service.createBooking(ana, { ...input("2098-04-03"), eventLocation: "Old Port" }, k, now);
  await assert.rejects(
    service.createBooking(ana, { ...input("2098-04-03"), eventLocation: "Plateau" }, k, now),
    IdempotencyKeyReused
  );
  // adding a location to a request that had none is a different body too
  const k2 = `key-7-${run}`;
  await service.createBooking(ana, input("2098-04-04"), k2, now);
  await assert.rejects(
    service.createBooking(ana, { ...input("2098-04-04"), eventLocation: "Plateau" }, k2, now),
    IdempotencyKeyReused
  );
});

test("same key with no location (blank or missing) still replays like before", async () => {
  const k = `key-8-${run}`;
  const first = await service.createBooking(ana, input("2098-04-05"), k, now);
  const again = await service.createBooking(ana, input("2098-04-05"), k, now);
  const blank = await service.createBooking(ana, { ...input("2098-04-05"), eventLocation: "  " }, k, now);
  const nul = await service.createBooking(ana, { ...input("2098-04-05"), eventLocation: null }, k, now);
  for (const r of [again, blank, nul]) {
    assert.equal(r.replayed, true);
    assert.equal(r.booking.id, first.booking.id);
  }
});

// a key saved before eventLocation existed: hashed the old way, and its stored
// booking has no eventLocation field. a retry of that request must still replay
test("a key saved before the change still replays", async () => {
  const k = `key-9-${run}`;
  const body = input("2098-04-06");
  const oldHash = crypto
    .createHash("sha256")
    .update(JSON.stringify([body.boothId, body.backdropId, body.eventDate, body.package]))
    .digest("hex");
  const oldBooking = { id: "1", customerId: String(ana.id), boothId: body.boothId, eventDate: body.eventDate };
  await pool.query(
    "INSERT INTO idempotency_keys (customer_id, key, request_hash, outcome) VALUES ($1, $2, $3, $4)",
    [ana.id, k, oldHash, { booking: oldBooking }]
  );

  const retry = await service.createBooking(ana, body, k, now);
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.booking, oldBooking);
});

test("customers only see their own bookings, staff see all", async () => {
  const { booking } = await service.createBooking(ana, input("2098-02-01"), key(), now);
  await assert.rejects(service.getBooking(kim, booking.id), Forbidden);
  assert.equal((await service.getBooking(staff, booking.id)).id, booking.id);

  const kims = await service.listBookings(kim);
  assert.ok(kims.every((b) => b.customerId === String(kim.id)));
  const all = await service.listBookings(staff);
  assert.ok(all.some((b) => b.id === booking.id));
});

test("cancel frees the date and other customers can't cancel", async () => {
  const { booking } = await service.createBooking(ana, input("2098-03-01"), key(), now);
  await assert.rejects(service.cancelBooking(kim, booking.id, now), Forbidden);

  const cancelled = await service.cancelBooking(ana, booking.id, now);
  assert.equal(cancelled.status, "cancelled");
  const avail = await service.getBoothAvailability("booth_dslr_01", "2098-03-01");
  assert.equal(avail.available, true);
});

test("missing booking is NotFound", async () => {
  await assert.rejects(service.getBooking(ana, "999999999"), NotFound);
  await assert.rejects(service.cancelBooking(ana, "999999999", now), NotFound);
});

test("malformed booking id is InvalidId, not NotFound", async () => {
  for (const bad of ["abc", "0", "-1", "007", "1.5", " 1", "1 ", "99999999999999999999", "9223372036854775808"]) {
    await assert.rejects(service.getBooking(ana, bad), InvalidId, `get ${bad}`);
    await assert.rejects(service.cancelBooking(ana, bad, now), InvalidId, `cancel ${bad}`);
  }
});
