// payment rules. no express, sql or http here.
//
// a payment is one thing we ask the provider to do: charge a booking's deposit,
// or refund a charge. its idempotency key is fixed when it's made, saved with it,
// and sent on every retry, so a retry after a timeout can't charge twice: the
// provider sees the same key and returns the first result.
//
// status: pending -> succeeded, or for charges pending -> declined, or
// pending -> voided (the booking was cancelled before we ever sent the charge)

export const CHARGE = "charge";
export const REFUND = "refund";

export const PENDING = "pending";
export const SUCCEEDED = "succeeded";
export const DECLINED = "declined";
export const VOIDED = "voided";

export class Payment {
  constructor({
    id = null,
    bookingId,
    kind,
    amountCents,
    idempotencyKey,
    status = PENDING,
    providerRef = null,
    refundOf = null,
    createdAt = null,
    updatedAt = null,
  }) {
    this.id = id;
    this.bookingId = bookingId;
    this.kind = kind;
    this.amountCents = amountCents;
    this.idempotencyKey = idempotencyKey;
    this.status = status;
    this.providerRef = providerRef;
    this.refundOf = refundOf;
    this.createdAt = createdAt;
    this.updatedAt = updatedAt;
  }

  // the deposit for a booking that's already saved (it needs the booking's id).
  // unique is a random string: booking ids start over if the database is reset,
  // and a key the provider has already seen would get that old charge's answer.
  // it's passed in so nothing in the domain is random
  static depositFor(booking, unique) {
    return new Payment({
      bookingId: booking.id,
      kind: CHARGE,
      amountCents: booking.depositCents,
      idempotencyKey: `charge-booking-${booking.id}-${unique}`,
    });
  }

  // gives back a charge that went through. one refund per charge, so the key
  // only depends on the charge's key
  refund() {
    return new Payment({
      bookingId: this.bookingId,
      kind: REFUND,
      amountCents: this.amountCents,
      idempotencyKey: `refund-of-${this.idempotencyKey}`,
      refundOf: this.id,
    });
  }

  isPending() {
    return this.status === PENDING;
  }

  // the provider said yes. its reference is kept so a refund can point at the charge
  succeed(providerRef) {
    this.status = SUCCEEDED;
    this.providerRef = providerRef;
  }

  decline(providerRef) {
    this.status = DECLINED;
    this.providerRef = providerRef;
  }

  // only for a charge that was never sent: once it has been, only the provider
  // knows whether the money moved, so we have to ask
  void() {
    this.status = VOIDED;
  }
}
