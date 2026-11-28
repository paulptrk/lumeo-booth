// the outbox table: jobs for the worker to send to the payment provider.
// a job is added in the same transaction as the payment it points at, so a
// payment never exists without a job to send it, and no job without its payment.

function toJob(row) {
  return {
    id: row.id,
    paymentId: row.payment_id,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lockedUntil: row.locked_until,
    lastError: row.last_error,
    createdAt: row.created_at,
    processedAt: row.processed_at,
  };
}

const COLUMNS = "id, payment_id, status, attempts, next_attempt_at, locked_until, last_error, created_at, processed_at";

export class OutboxRepository {
  constructor(db) {
    this.db = db;
  }

  async enqueue(paymentId, now) {
    const { rows } = await this.db.query(
      `INSERT INTO outbox (payment_id, next_attempt_at) VALUES ($1, $2) RETURNING ${COLUMNS}`,
      [paymentId, now]
    );
    return toJob(rows[0]);
  }

  // takes up to `limit` due jobs for this worker: sets a lease on them and counts
  // the attempt, in one statement that commits on its own. SKIP LOCKED means two
  // workers claiming at the same moment get different jobs, and the lease keeps
  // the others away until it runs out. the provider call happens after this, with
  // no transaction open. bookingIds narrows it to those bookings' jobs (tests)
  async claim(now, leaseMs, { limit = 10, bookingIds = null } = {}) {
    const { rows } = await this.db.query(
      `UPDATE outbox
       SET locked_until = $1::timestamptz + make_interval(secs => $2::double precision / 1000),
           attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= $1
           AND (locked_until IS NULL OR locked_until <= $1)
           AND ($4::bigint[] IS NULL OR payment_id IN (SELECT id FROM payments WHERE booking_id = ANY($4)))
         ORDER BY next_attempt_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`,
      [now, leaseMs, limit, bookingIds]
    );
    return rows.map(toJob);
  }

  async findByPaymentId(paymentId) {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM outbox WHERE payment_id = $1`, [paymentId]);
    return rows[0] ? toJob(rows[0]) : null;
  }

  async findById(id, { lock = false } = {}) {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM outbox WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
    return rows[0] ? toJob(rows[0]) : null;
  }

  async complete(id, now) {
    await this.db.query(
      "UPDATE outbox SET status = 'done', processed_at = $2, locked_until = NULL, last_error = NULL WHERE id = $1",
      [id, now]
    );
  }

  // try again at `at`. the lease is dropped so it doesn't hold the job back.
  // this and markDead leave a job that's no longer pending alone: a worker that
  // was too slow mustn't overwrite what another one already finished
  async reschedule(id, at, error) {
    await this.db.query(
      "UPDATE outbox SET next_attempt_at = $2, locked_until = NULL, last_error = $3 WHERE id = $1 AND status = 'pending'",
      [id, at, error]
    );
  }

  // the provider rejected the request itself, so repeating it can't help.
  // staff have to look at it, and can requeue it
  async markDead(id, now, error) {
    await this.db.query(
      `UPDATE outbox SET status = 'dead', processed_at = $2, locked_until = NULL, last_error = $3
       WHERE id = $1 AND status = 'pending'`,
      [id, now, error]
    );
  }

  // puts a dead job back. its payment, and so its idempotency key, stay the same.
  // attempts isn't reset: the worker relies on 1 meaning "never sent before"
  async requeue(id, now) {
    const { rows } = await this.db.query(
      `UPDATE outbox SET status = 'pending', next_attempt_at = $2, processed_at = NULL, locked_until = NULL
       WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, now]
    );
    return toJob(rows[0]);
  }
}
