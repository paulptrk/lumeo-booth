import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Booking,
  businessDate,
  holdEndsAt,
  CANCELLED,
  CONFIRMED,
  PENDING_PAYMENT,
  DEPOSIT_CENTS,
} from "../../src/domain/booking.js";
import {
  Forbidden,
  BoothNotBookable,
  BackdropNotAvailable,
  InvalidPackage,
  InvalidEventDate,
  InvalidEventLocation,
  BookingCancelled,
} from "../../src/domain/errors.js";

const booth = { id: "booth_dslr_01", active: true };
const backdrop = { id: "backdrop_pillowcase_blue", active: true };
const today = "2026-11-10";

function newBooking(overrides = {}) {
  return Booking.create({
    customerId: "1",
    booth,
    backdrop,
    eventDate: "2026-12-05",
    pkg: "digital_only",
    today,
    ...overrides,
  });
}

const owner = { id: 1, role: "customer" };
const otherCustomer = { id: 2, role: "customer" };
const staff = { id: 99, role: "staff" };

test("create gives a pending booking with the deposit", () => {
  const b = newBooking();
  assert.equal(b.status, PENDING_PAYMENT);
  assert.equal(b.depositCents, DEPOSIT_CENTS);
  assert.equal(b.boothId, "booth_dslr_01");
});

test("create rejects inactive or missing booth", () => {
  assert.throws(() => newBooking({ booth: { id: "booth_360_01", active: false } }), BoothNotBookable);
  assert.throws(() => newBooking({ booth: null }), BoothNotBookable);
});

test("create rejects inactive backdrop", () => {
  assert.throws(() => newBooking({ backdrop: { id: "x", active: false } }), BackdropNotAvailable);
});

test("create rejects unknown package", () => {
  assert.throws(() => newBooking({ pkg: "everything" }), InvalidPackage);
});

test("create rejects past, today, and invalid dates", () => {
  assert.throws(() => newBooking({ eventDate: "2026-11-01" }), InvalidEventDate);
  assert.throws(() => newBooking({ eventDate: today }), InvalidEventDate);
  assert.throws(() => newBooking({ eventDate: "2026-02-31" }), InvalidEventDate);
  assert.throws(() => newBooking({ eventDate: "next friday" }), InvalidEventDate);
});

test("event location is trimmed", () => {
  assert.equal(newBooking({ eventLocation: "  Hotel Bonaventure, Montréal  " }).eventLocation, "Hotel Bonaventure, Montréal");
});

test("missing or blank event location is null", () => {
  assert.equal(newBooking().eventLocation, null);
  assert.equal(newBooking({ eventLocation: null }).eventLocation, null);
  assert.equal(newBooking({ eventLocation: "" }).eventLocation, null);
  assert.equal(newBooking({ eventLocation: "   " }).eventLocation, null);
});

test("event location over 200 characters is rejected, 200 is fine", () => {
  assert.equal(newBooking({ eventLocation: "a".repeat(200) }).eventLocation.length, 200);
  // the limit is checked after trimming
  assert.equal(newBooking({ eventLocation: ` ${"a".repeat(200)} ` }).eventLocation.length, 200);
  assert.throws(() => newBooking({ eventLocation: "a".repeat(201) }), InvalidEventLocation);
});

test("event location that isn't a string is rejected", () => {
  for (const bad of [123, true, {}, ["x"]]) {
    assert.throws(() => newBooking({ eventLocation: bad }), InvalidEventLocation);
  }
});

test("businessDate is the date in montréal, not in UTC", () => {
  // 8 pm in montréal (EST, UTC-5) is already the next day in UTC
  assert.equal(businessDate(new Date("2026-11-17T01:00:00Z")), "2026-11-16");
  // summer is EDT, UTC-4
  assert.equal(businessDate(new Date("2026-07-01T03:30:00Z")), "2026-06-30");
  assert.equal(businessDate(new Date("2026-07-01T04:30:00Z")), "2026-07-01");
  // same day in both
  assert.equal(businessDate(new Date("2026-11-16T15:00:00Z")), "2026-11-16");
});

test("at 8 pm in montréal, tomorrow can be booked", () => {
  const today = businessDate(new Date("2026-11-17T01:00:00Z"));
  assert.equal(newBooking({ eventDate: "2026-11-17", today }).eventDate, "2026-11-17");
  assert.throws(() => newBooking({ eventDate: "2026-11-16", today }), InvalidEventDate);
});

test("owner and staff can view, other customers can't", () => {
  const b = newBooking();
  assert.equal(b.canBeViewedBy(owner), true);
  assert.equal(b.canBeViewedBy(staff), true);
  assert.equal(b.canBeViewedBy(otherCustomer), false);
});

test("owner id as number still matches customer id from postgres (string)", () => {
  const b = newBooking({ customerId: "1" });
  assert.equal(b.isOwnedBy({ id: 1, role: "customer" }), true);
});

test("other customer can't cancel", () => {
  const b = newBooking();
  assert.throws(() => b.cancel(otherCustomer, "2026-11-10T12:00:00Z"), Forbidden);
  assert.equal(b.status, PENDING_PAYMENT);
});

test("cancel twice is the same end state", () => {
  const b = newBooking();
  b.cancel(owner, "2026-11-10T12:00:00Z");
  b.cancel(owner, "2026-11-10T13:00:00Z");
  assert.equal(b.status, CANCELLED);
  assert.equal(b.cancelledAt, "2026-11-10T12:00:00Z");
});

test("staff can cancel any booking", () => {
  const b = newBooking();
  b.cancel(staff, "2026-11-10T12:00:00Z");
  assert.equal(b.status, CANCELLED);
});

test("confirm payment on a cancelled booking fails", () => {
  const b = newBooking();
  b.cancel(owner, "2026-11-10T12:00:00Z");
  assert.throws(() => b.confirmPayment(), BookingCancelled);
});

test("confirm payment moves pending to confirmed", () => {
  const b = newBooking();
  b.confirmPayment();
  assert.equal(b.status, CONFIRMED);
});

// the 15 minute hold

const bookedAt = new Date("2026-11-10T12:00:00Z");
const at = (minutes, ms = 0) => new Date(bookedAt.getTime() + minutes * 60_000 + ms);
const held = () => newBooking({ holdExpiresAt: holdEndsAt(bookedAt) });

test("the hold ends 15 minutes after booking", () => {
  assert.equal(holdEndsAt(bookedAt).toISOString(), "2026-11-10T12:15:00.000Z");
  assert.equal(held().isHoldExpired(at(15, -1)), false);
  assert.equal(held().isHoldExpired(at(15)), true);
});

test("expire cancels a pending booking only once its hold has run out", () => {
  const b = held();
  assert.equal(b.expire(at(14)), false);
  assert.equal(b.status, PENDING_PAYMENT);
  assert.equal(b.expire(at(16)), true);
  assert.equal(b.status, CANCELLED);
  assert.equal(b.cancellationReason, "hold_expired");
});

test("a confirmed booking never expires", () => {
  const b = held();
  b.confirmPayment();
  assert.equal(b.expire(at(60)), false);
  assert.equal(b.status, CONFIRMED);
});

test("payment before the hold ends confirms the booking", () => {
  const b = held();
  assert.equal(b.acceptPayment(at(14)), true);
  assert.equal(b.status, CONFIRMED);
});

test("payment after the hold ends is not accepted, even if no sweep ran yet", () => {
  const b = held();
  assert.equal(b.acceptPayment(at(15)), false);
  assert.equal(b.status, CANCELLED);
  assert.equal(b.cancellationReason, "hold_expired");
});

test("payment on a booking the customer cancelled is not accepted", () => {
  const b = held();
  b.cancel(owner, at(1));
  assert.equal(b.acceptPayment(at(2)), false);
  assert.equal(b.cancellationReason, "customer");
});

test("cancel records who cancelled", () => {
  const b = held();
  b.cancel(staff, at(1));
  assert.equal(b.cancellationReason, "staff");
});

test("a declined card cancels a pending booking and leaves a cancelled one as it was", () => {
  const b = held();
  b.declinePayment(at(1));
  assert.deepEqual([b.status, b.cancellationReason], [CANCELLED, "payment_declined"]);

  const cancelled = held();
  cancelled.cancel(owner, at(1));
  cancelled.declinePayment(at(2));
  assert.equal(cancelled.cancellationReason, "customer");
});
