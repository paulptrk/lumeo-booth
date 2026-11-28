// booking rules. no express or sql here.
// dates are "YYYY-MM-DD" strings and the current time is passed in,
// so nothing in this file reads the clock.
//
// status: pending_payment -> confirmed, and either one -> cancelled.
// a new booking is held for HOLD_MINUTES waiting for its deposit. after that the
// hold has expired: the booking can't be confirmed any more and the sweep cancels it
// "one booth per date" is not checked here. the unique index in the db
// enforces it, and the repository turns a violation into BoothUnavailable.

import {
  Forbidden,
  BoothNotBookable,
  BackdropNotAvailable,
  InvalidPackage,
  InvalidEventDate,
  InvalidEventLocation,
  BookingCancelled,
} from "./errors.js";

export const PENDING_PAYMENT = "pending_payment";
export const CONFIRMED = "confirmed";
export const CANCELLED = "cancelled";

export const STAFF = "staff";
export const PACKAGES = ["digital_only", "digital_plus_prints"];
export const DEPOSIT_CENTS = 15000;
export const EVENT_LOCATION_MAX = 200;
export const HOLD_MINUTES = 15;

// why a booking was cancelled (null for one that isn't)
export const CANCELLED_BY_CUSTOMER = "customer";
export const CANCELLED_BY_STAFF = "staff";
export const HOLD_EXPIRED = "hold_expired";
export const PAYMENT_DECLINED = "payment_declined";

// when a hold that starts at `now` runs out
export function holdEndsAt(now, minutes = HOLD_MINUTES) {
  return new Date(new Date(now).getTime() + minutes * 60_000);
}

// lumeo runs in montréal, so "today" is the date there, not in UTC (at 8 pm in
// montréal it is already tomorrow in UTC). America/Toronto is the IANA zone
// montréal uses; America/Montreal is an old alias for it
export const BUSINESS_TIME_ZONE = "America/Toronto";

const businessDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// the "YYYY-MM-DD" date that the moment `now` falls on in montréal
export function businessDate(now) {
  const p = Object.fromEntries(businessDateFormat.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // catches things like 2026-02-31
  const d = new Date(value + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// optional. missing or blank -> null, otherwise trimmed. added after the first
// version of the api, so old clients just don't send it
export function normalizeEventLocation(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new InvalidEventLocation();
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > EVENT_LOCATION_MAX) throw new InvalidEventLocation();
  return trimmed;
}

export class Booking {
  constructor({
    id = null,
    customerId,
    boothId,
    backdropId,
    eventDate,
    pkg,
    eventLocation = null,
    status = PENDING_PAYMENT,
    depositCents = DEPOSIT_CENTS,
    createdAt = null,
    cancelledAt = null,
    holdExpiresAt = null,
    cancellationReason = null,
  }) {
    this.id = id;
    this.customerId = customerId;
    this.boothId = boothId;
    this.backdropId = backdropId;
    this.eventDate = eventDate;
    this.pkg = pkg;
    this.eventLocation = eventLocation;
    this.status = status;
    this.depositCents = depositCents;
    this.createdAt = createdAt;
    this.cancelledAt = cancelledAt;
    this.holdExpiresAt = holdExpiresAt;
    this.cancellationReason = cancellationReason;
  }

  // booth and backdrop are loaded by the repository and passed in.
  // holdExpiresAt is when the unpaid hold runs out (see holdEndsAt)
  static create({ customerId, booth, backdrop, eventDate, pkg, eventLocation, today, holdExpiresAt = null }) {
    if (!booth || !booth.active) throw new BoothNotBookable();
    if (!backdrop || !backdrop.active) throw new BackdropNotAvailable();
    if (!PACKAGES.includes(pkg)) throw new InvalidPackage();
    if (!isValidDate(eventDate) || eventDate <= today) throw new InvalidEventDate();
    const location = normalizeEventLocation(eventLocation);

    return new Booking({
      customerId,
      boothId: booth.id,
      backdropId: backdrop.id,
      eventDate,
      pkg,
      eventLocation: location,
      holdExpiresAt,
    });
  }

  // ids from postgres BIGINT come back as strings, so compare as strings
  isOwnedBy(actor) {
    return String(actor.id) === String(this.customerId);
  }

  canBeViewedBy(actor) {
    return actor.role === STAFF || this.isOwnedBy(actor);
  }

  cancel(actor, now) {
    if (!this.canBeViewedBy(actor)) throw new Forbidden();
    // cancelling twice ends in the same state, so just return
    if (this.status === CANCELLED) return;
    this.markCancelled(now, actor.role === STAFF ? CANCELLED_BY_STAFF : CANCELLED_BY_CUSTOMER);
  }

  markCancelled(now, reason) {
    this.status = CANCELLED;
    this.cancelledAt = now;
    this.cancellationReason = reason;
  }

  // still waiting for payment, and its hold has run out
  isHoldExpired(now) {
    return this.status === PENDING_PAYMENT && this.holdExpiresAt !== null && new Date(now) >= new Date(this.holdExpiresAt);
  }

  // the sweep calls this. returns true if the booking was cancelled now
  expire(now) {
    if (!this.isHoldExpired(now)) return false;
    this.markCancelled(now, HOLD_EXPIRED);
    return true;
  }

  confirmPayment() {
    // payment came in after the booking was cancelled (e.g. it expired)
    if (this.status === CANCELLED) throw new BookingCancelled();
    this.status = CONFIRMED;
  }

  // the deposit charge went through. returns true if the booking is now confirmed,
  // false if it was cancelled first (by the customer, or its hold ran out, now or
  // earlier) and the money has to go back
  acceptPayment(now) {
    this.expire(now);
    if (this.status === CANCELLED) return false;
    this.confirmPayment();
    return true;
  }

  // the provider declined the card: the date is given back straight away
  declinePayment(now) {
    if (this.status !== PENDING_PAYMENT) return;
    this.markCancelled(now, PAYMENT_DECLINED);
  }
}
