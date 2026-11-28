// data mapper for bookings: all the booking sql lives here.
// turns rows into Booking objects and back. db can be the pool or a client
// inside a transaction (the service decides).

import { Booking } from "../domain/booking.js";
import { BoothUnavailable } from "../domain/errors.js";

const UNIQUE_VIOLATION = "23505";
const ONE_PER_BOOTH_DATE = "bookings_one_active_per_booth_date";

const COLUMNS = `id, customer_id, booth_id, backdrop_id, event_date, package,
  event_location, status, deposit_amount_cents, created_at, cancelled_at,
  hold_expires_at, cancellation_reason`;

function toBooking(row) {
  return new Booking({
    id: row.id,
    customerId: row.customer_id,
    boothId: row.booth_id,
    backdropId: row.backdrop_id,
    eventDate: row.event_date,
    pkg: row.package,
    eventLocation: row.event_location,
    status: row.status,
    depositCents: row.deposit_amount_cents,
    createdAt: row.created_at,
    cancelledAt: row.cancelled_at,
    holdExpiresAt: row.hold_expires_at,
    cancellationReason: row.cancellation_reason,
  });
}

export class BookingRepository {
  constructor(db) {
    this.db = db;
  }

  // no "is it free?" select first. the unique index decides, so if two requests
  // insert the same booth + date at the same time only one row gets in
  async insert(booking) {
    try {
      const { rows } = await this.db.query(
        `INSERT INTO bookings
           (customer_id, booth_id, backdrop_id, event_date, package, event_location, status,
            deposit_amount_cents, hold_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${COLUMNS}`,
        [
          booking.customerId,
          booking.boothId,
          booking.backdropId,
          booking.eventDate,
          booking.pkg,
          booking.eventLocation,
          booking.status,
          booking.depositCents,
          booking.holdExpiresAt,
        ]
      );
      return toBooking(rows[0]);
    } catch (err) {
      if (err.code === UNIQUE_VIOLATION && err.constraint === ONE_PER_BOOTH_DATE) {
        throw new BoothUnavailable();
      }
      throw err;
    }
  }

  // the id must already be valid (see domain/ids.js), the service checks it.
  // lock: true adds FOR UPDATE so two writers on the same booking take turns.
  // only does anything inside a transaction
  async findById(id, { lock = false } = {}) {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM bookings WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
      [id]
    );
    return rows[0] ? toBooking(rows[0]) : null;
  }

  async listByCustomer(customerId) {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM bookings WHERE customer_id = $1 ORDER BY event_date, id`,
      [customerId]
    );
    return rows.map(toBooking);
  }

  async listAll() {
    const { rows } = await this.db.query(`SELECT ${COLUMNS} FROM bookings ORDER BY event_date, id`);
    return rows.map(toBooking);
  }

  async isBoothBooked(boothId, eventDate) {
    const { rows } = await this.db.query(
      "SELECT 1 FROM bookings WHERE booth_id = $1 AND event_date = $2 AND status <> 'cancelled'",
      [boothId, eventDate]
    );
    return rows.length > 0;
  }

  // pending bookings whose hold ran out by `now`, locked for the expiry sweep.
  // SKIP LOCKED passes over a booking a payment is being finished for right now:
  // the payment decides it, and if it's still pending the next sweep gets it.
  // bookingIds narrows the sweep (tests use it to stay away from other data)
  async lockExpiredHolds(now, { limit = 100, bookingIds = null } = {}) {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM bookings
       WHERE status = 'pending_payment' AND hold_expires_at <= $1
         AND ($3::bigint[] IS NULL OR id = ANY($3))
       ORDER BY hold_expires_at
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [now, limit, bookingIds]
    );
    return rows.map(toBooking);
  }

  // only the status and the cancel fields change after a booking is created
  async save(booking) {
    await this.db.query(
      "UPDATE bookings SET status = $2, cancelled_at = $3, cancellation_reason = $4 WHERE id = $1",
      [booking.id, booking.status, booking.cancelledAt, booking.cancellationReason]
    );
  }
}
