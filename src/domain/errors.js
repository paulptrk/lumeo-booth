// domain errors only carry a code. the interface layer decides the http status.
// files in domain/ only import each other (no express, no sql).

export class DomainError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class NotFound extends DomainError {
  constructor(message = "Not found") {
    super("not_found", message);
  }
}

export class Unauthenticated extends DomainError {
  constructor(message = "Authentication required") {
    super("unauthenticated", message);
  }
}

export class Forbidden extends DomainError {
  constructor(message = "Not allowed") {
    super("forbidden", message);
  }
}

export class InvalidId extends DomainError {
  constructor(message = "Id must be a positive whole number") {
    super("invalid_id", message);
  }
}

// booking errors

export class BoothUnavailable extends DomainError {
  constructor() {
    super("booth_unavailable", "This booth is already booked on that date");
  }
}

export class BoothNotBookable extends DomainError {
  constructor() {
    super("booth_not_bookable", "This booth doesn't exist or can't be booked");
  }
}

export class BackdropNotAvailable extends DomainError {
  constructor() {
    super("backdrop_not_available", "This backdrop doesn't exist or isn't available");
  }
}

export class InvalidPackage extends DomainError {
  constructor() {
    super("invalid_package", "Package must be digital_only or digital_plus_prints");
  }
}

export class InvalidEventDate extends DomainError {
  constructor() {
    super("invalid_event_date", "Event date must be a valid future date (YYYY-MM-DD)");
  }
}

export class InvalidEventLocation extends DomainError {
  constructor() {
    super("invalid_event_location", "Event location must be text of at most 200 characters");
  }
}

export class BookingCancelled extends DomainError {
  constructor() {
    super("booking_cancelled", "This booking was cancelled");
  }
}

export class IdempotencyKeyRequired extends DomainError {
  constructor() {
    super("idempotency_key_required", "POST /bookings needs an Idempotency-Key header");
  }
}

export class IdempotencyKeyReused extends DomainError {
  constructor() {
    super("idempotency_key_reused", "This Idempotency-Key was already used for a different request");
  }
}

// admin and payment errors

export class OutboxJobNotDead extends DomainError {
  constructor() {
    super("outbox_job_not_dead", "Only a job that gave up (dead) can be requeued");
  }
}

export class InvalidProviderSettings extends DomainError {
  constructor() {
    super(
      "invalid_provider_settings",
      "failRate, timeoutRate and declineRate must be numbers from 0 to 1, latencyMs a whole number from 0 to 10000"
    );
  }
}

// the mock payment provider didn't answer. not the client's fault, so a 502
export class PaymentProviderUnavailable extends DomainError {
  constructor() {
    super("payment_provider_unavailable", "The payment provider did not answer");
  }
}

// auth errors

export class InvalidEmail extends DomainError {
  constructor() {
    super("invalid_email", "Email must be a valid address of at most 254 characters");
  }
}

export class InvalidPassword extends DomainError {
  constructor() {
    super("invalid_password", "Password must be at least 8 characters and at most 72 bytes");
  }
}

export class EmailTaken extends DomainError {
  constructor() {
    super("email_taken", "An account with this email already exists");
  }
}
