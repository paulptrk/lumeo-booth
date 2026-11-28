// what the payment worker does (src/worker.js calls these in a loop): expire
// unpaid holds, and send the outbox's jobs to the payment provider.
//
// a job goes through three steps, and no transaction stays open during the call:
//   1. claim it: take a lease and count the attempt (commits on its own)
//   2. call the provider, with a timeout and a few quick retries
//   3. record the answer in a transaction that locks the booking, so this and a
//      cancel or the expiry sweep take turns, and the later one sees what the
//      earlier one did
// if the worker dies anywhere in between, the lease runs out and the job is sent
// again with the same idempotency key, so the provider doesn't do it twice.
//
// the clock and the provider are passed in so tests can control them

import { pool } from "../db/pool.js";
import { withTransaction } from "../db/transaction.js";
import { CANCELLED } from "../domain/booking.js";
import { CHARGE, SUCCEEDED, DECLINED } from "../domain/payment.js";
import { BookingRepository } from "../repositories/bookingRepository.js";
import { PaymentRepository } from "../repositories/paymentRepository.js";
import { OutboxRepository } from "../repositories/outboxRepository.js";
import { ProviderError } from "../gateways/paymentProvider.js";
import { backoffMs, callWithRetry } from "../lib/retry.js";
import { loadPaymentConfig } from "../config.js";

const quiet = () => {};

// cancels the pending bookings whose hold ran out, which frees their dates.
// returns the ids it cancelled
export async function expireHolds(now, { bookingIds = null, log = quiet } = {}) {
  const expired = await withTransaction(async (client) => {
    const repo = new BookingRepository(client);
    const ids = [];
    for (const booking of await repo.lockExpiredHolds(now, { bookingIds })) {
      if (!booking.expire(now)) continue;
      await repo.save(booking);
      ids.push(String(booking.id));
    }
    return ids;
  });
  for (const id of expired) log(`booking ${id}: hold expired, cancelled`);
  return expired;
}

// claims the due jobs and works on them side by side (so each one is done well
// within its lease). returns how many it claimed
export async function processOutbox({
  provider,
  config = loadPaymentConfig(),
  clock = () => new Date(),
  bookingIds = null,
  sleep,
  log = quiet,
}) {
  const jobs = await new OutboxRepository(pool).claim(clock(), config.leaseMs, { bookingIds });
  const results = await Promise.allSettled(
    jobs.map((job) => processJob(job, { provider, config, clock, sleep, log }))
  );
  // something broke on our side (the db, a bug). the job is left as it is: its
  // lease runs out and it's picked up again
  results.forEach((result, i) => {
    if (result.status === "rejected") log(`job ${jobs[i].id}: failed, will be picked up again: ${result.reason.message}`);
  });
  return jobs.length;
}

async function processJob(job, { provider, config, clock, sleep, log }) {
  const payments = new PaymentRepository(pool);
  const payment = await payments.findById(job.paymentId);
  if (!payment) return;
  if (!payment.isPending()) return new OutboxRepository(pool).complete(job.id, clock());

  // attempts is 1 only if this charge has never been sent to the provider
  if (payment.kind === CHARGE && job.attempts === 1 && (await voidIfCancelled(job, payment, clock(), log))) return;

  const chargeId = payment.kind === CHARGE ? null : (await payments.findById(payment.refundOf)).providerRef;

  let answer;
  try {
    answer = await callWithRetry((signal) => send(provider, payment, chargeId, signal), { ...config.call, sleep });
  } catch (err) {
    return recordFailure(job, payment, err, config, clock(), log);
  }
  await recordAnswer(job, payment, answer, clock(), log);
}

// one call to the provider. every retry of a payment sends the same key
async function send(provider, payment, chargeId, signal) {
  const { idempotencyKey, amountCents } = payment;
  const answer =
    payment.kind === CHARGE
      ? await provider.charge({ idempotencyKey, amountCents, reference: String(payment.bookingId) }, { signal })
      : await provider.refund({ idempotencyKey, amountCents, chargeId }, { signal });

  const expected = payment.kind === CHARGE ? [SUCCEEDED, DECLINED] : [SUCCEEDED];
  if (!expected.includes(answer?.status)) {
    // we can't tell what happened, so ask again
    throw new ProviderError(`unexpected provider answer: ${answer?.status}`, { transient: true });
  }
  return answer;
}

// a booking cancelled (or expired) before its charge was ever sent: don't take
// the money just to give it back. returns true if the charge was voided
async function voidIfCancelled(job, payment, now, log) {
  const voided = await withTransaction(async (client) => {
    const bookings = new BookingRepository(client);
    const booking = await bookings.findById(payment.bookingId, { lock: true });
    if (booking.expire(now)) await bookings.save(booking);
    if (booking.status !== CANCELLED) return false;

    // check again with the job locked: if our lease ran out and another worker
    // claimed it, that one may have sent the charge, and voiding would be wrong
    const outbox = new OutboxRepository(client);
    const current = await outbox.findById(job.id, { lock: true });
    if (!current || current.status !== "pending" || current.attempts !== 1) return false;

    payment.void();
    await new PaymentRepository(client).save(payment);
    await outbox.complete(job.id, now);
    return true;
  });
  if (voided) log(`payment ${payment.id}: booking ${payment.bookingId} was cancelled, charge not sent`);
  return voided;
}

// a transient failure (timeout, 5xx) never gives up: the money may have moved,
// and asking again with the same key is how we find out. only an answer that
// retrying can't change marks the job dead, for staff to look at
async function recordFailure(job, payment, err, config, now, log) {
  const outbox = new OutboxRepository(pool);
  if (!err.transient) {
    await outbox.markDead(job.id, now, err.message);
    log(`payment ${payment.id}: gave up, needs staff: ${err.message}`);
    return;
  }
  const next = new Date(now.getTime() + backoffMs(job.attempts, config.job));
  await outbox.reschedule(job.id, next, err.message);
  log(`payment ${payment.id}: attempt ${job.attempts} failed, next at ${next.toISOString()}: ${err.message}`);
}

async function recordAnswer(job, sent, answer, now, log) {
  const outcome = await withTransaction(async (client) => {
    const bookings = new BookingRepository(client);
    const payments = new PaymentRepository(client);
    const outbox = new OutboxRepository(client);

    // booking first: it's the lock cancel and the expiry sweep take too
    const booking = await bookings.findById(sent.bookingId, { lock: true });
    const payment = await payments.findById(sent.id, { lock: true });
    if (!booking || !payment) return null;
    // another worker already recorded it (our lease had run out)
    if (!payment.isPending()) {
      await outbox.complete(job.id, now);
      return null;
    }

    let message;
    if (answer.status === DECLINED) {
      payment.decline(answer.id);
      booking.declinePayment(now);
      await bookings.save(booking);
      message = `declined, booking ${booking.id} is ${booking.status}`;
    } else {
      payment.succeed(answer.id);
      if (payment.kind !== CHARGE) {
        message = `refunded booking ${booking.id}`;
      } else if (booking.acceptPayment(now)) {
        await bookings.save(booking);
        message = `paid, booking ${booking.id} confirmed`;
      } else {
        // the money came in after the booking was cancelled or its hold ran out:
        // give it back. the refund goes through the outbox like any payment
        await bookings.save(booking);
        const refund = await payments.insert(payment.refund());
        if (refund) await outbox.enqueue(refund.id, now);
        message = `paid too late for booking ${booking.id} (${booking.cancellationReason}), refund queued`;
      }
    }

    await payments.save(payment);
    await outbox.complete(job.id, now);
    return message;
  });
  if (outcome) log(`payment ${sent.id}: ${outcome}`);
}
