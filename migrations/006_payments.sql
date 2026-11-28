-- deposit payments. a booking is held for a while (15 min by default) waiting for
-- its deposit. the charge goes to the payment provider through the outbox: the
-- booking, its payment and the outbox job are written in one transaction, and a
-- worker sends the job to the provider afterwards (retrying with the same key).

-- both nullable, so old rows and old code keep working (additive)
ALTER TABLE bookings
  ADD COLUMN hold_expires_at TIMESTAMPTZ,
  ADD COLUMN cancellation_reason TEXT
    CONSTRAINT bookings_cancellation_reason_check
    CHECK (cancellation_reason IN ('customer', 'staff', 'hold_expired', 'payment_declined'));

-- bookings waiting for payment from before this migration get the normal hold,
-- so the first sweep expires them and frees their dates
UPDATE bookings SET hold_expires_at = created_at + interval '15 minutes'
WHERE status = 'pending_payment';

-- what the expiry sweep looks for
CREATE INDEX bookings_pending_hold_idx ON bookings (hold_expires_at) WHERE status = 'pending_payment';

-- one row per call we make to the provider's books: the deposit charge, and a
-- refund when the money came in after the hold ran out. the idempotency key is
-- fixed when the row is made and sent on every retry, so the provider never
-- charges twice. cascade so deleting a booking (tests) deletes its payments
CREATE TABLE payments (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_id      BIGINT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('charge', 'refund')),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents >= 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'declined', 'voided')),
  provider_ref    TEXT,
  refund_of       BIGINT REFERENCES payments(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'refund') = (refund_of IS NOT NULL))
);

CREATE INDEX payments_booking_id_idx ON payments (booking_id);

-- the outbox: one job per payment, for the worker to send to the provider.
-- locked_until is a lease: a worker claims a job by setting it, so another worker
-- skips the job until it runs out (if a worker dies mid-call, the job comes back)
CREATE TABLE outbox (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id      BIGINT NOT NULL UNIQUE REFERENCES payments(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  locked_until    TIMESTAMPTZ,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at    TIMESTAMPTZ
);

CREATE INDEX outbox_due_idx ON outbox (next_attempt_at) WHERE status = 'pending';
