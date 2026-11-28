// data mapper for payments: all the payments sql lives here.
// db can be the pool or a client inside a transaction (the service decides).

import { Payment } from "../domain/payment.js";

const COLUMNS = `id, booking_id, kind, amount_cents, idempotency_key, status, provider_ref,
  refund_of, created_at, updated_at`;

function toPayment(row) {
  return new Payment({
    id: row.id,
    bookingId: row.booking_id,
    kind: row.kind,
    amountCents: row.amount_cents,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    providerRef: row.provider_ref,
    refundOf: row.refund_of,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export class PaymentRepository {
  constructor(db) {
    this.db = db;
  }

  // the key is unique, so there's one refund per charge: returns null if it already
  // exists. (one deposit per booking is its own unique index, see migration 007)
  async insert(payment) {
    const { rows } = await this.db.query(
      `INSERT INTO payments (booking_id, kind, amount_cents, idempotency_key, status, refund_of)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [payment.bookingId, payment.kind, payment.amountCents, payment.idempotencyKey, payment.status, payment.refundOf]
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  async findById(id, { lock = false } = {}) {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM payments WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
      [id]
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  async save(payment) {
    await this.db.query("UPDATE payments SET status = $2, provider_ref = $3, updated_at = now() WHERE id = $1", [
      payment.id,
      payment.status,
      payment.providerRef,
    ]);
  }

  // for the admin view: payments with their outbox jobs. unfinished ones (pending
  // or dead) come first, so the limit can't hide an old stuck refund. then newest
  async listWithJobs(limit = 100) {
    const { rows } = await this.db.query(
      `SELECT p.id, p.booking_id, p.kind, p.amount_cents, p.idempotency_key, p.status, p.provider_ref,
              p.refund_of, p.created_at, p.updated_at,
              o.id AS job_id, o.status AS job_status, o.attempts, o.next_attempt_at, o.last_error, o.processed_at
       FROM payments p LEFT JOIN outbox o ON o.payment_id = p.id
       ORDER BY (o.status IN ('pending', 'dead')) DESC NULLS LAST, p.id DESC
       LIMIT $1`,
      [limit]
    );
    return rows.map((row) => ({
      payment: toPayment(row),
      job: row.job_id
        ? {
            id: row.job_id,
            status: row.job_status,
            attempts: row.attempts,
            nextAttemptAt: row.next_attempt_at,
            lastError: row.last_error,
            processedAt: row.processed_at,
          }
        : null,
    }));
  }
}
