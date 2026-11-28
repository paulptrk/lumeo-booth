// staff-only use cases around payments: look at them, put a dead job back in the
// queue, and set the mock provider's faults. every function checks the role
// itself, so no route can forget to

import { withTransaction } from "../db/transaction.js";
import { pool } from "../db/pool.js";
import { STAFF } from "../domain/booking.js";
import {
  Forbidden,
  NotFound,
  InvalidId,
  OutboxJobNotDead,
  InvalidProviderSettings,
  PaymentProviderUnavailable,
} from "../domain/errors.js";
import { isId } from "../domain/ids.js";
import { PaymentRepository } from "../repositories/paymentRepository.js";
import { OutboxRepository } from "../repositories/outboxRepository.js";
import { createPaymentProvider } from "../gateways/paymentProvider.js";
import { withTimeout } from "../lib/retry.js";
import { loadPaymentConfig } from "../config.js";

function requireStaff(actor) {
  if (actor.role !== STAFF) throw new Forbidden("Only staff can use the admin endpoints");
}

function toJobDto(job) {
  return {
    id: String(job.id),
    status: job.status,
    attempts: job.attempts,
    nextAttemptAt: job.nextAttemptAt,
    lastError: job.lastError,
    processedAt: job.processedAt,
  };
}

function toPaymentDto({ payment, job }) {
  return {
    id: String(payment.id),
    bookingId: String(payment.bookingId),
    kind: payment.kind,
    status: payment.status,
    amountCents: payment.amountCents,
    idempotencyKey: payment.idempotencyKey,
    providerRef: payment.providerRef,
    refundOf: payment.refundOf === null ? null : String(payment.refundOf),
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
    job: job && toJobDto(job),
  };
}

// up to 100 payments, each with its outbox job: unfinished ones first, then newest
export async function listPayments(actor) {
  requireStaff(actor);
  return (await new PaymentRepository(pool).listWithJobs()).map(toPaymentDto);
}

// sends a dead job again, with the same payment and so the same idempotency key
export async function requeueJob(actor, id, now) {
  requireStaff(actor);
  if (!isId(id)) throw new InvalidId();
  return withTransaction(async (client) => {
    const outbox = new OutboxRepository(client);
    const job = await outbox.findById(id, { lock: true });
    if (!job) throw new NotFound("Outbox job not found");
    if (job.status !== "dead") throw new OutboxJobNotDead();
    return toJobDto(await outbox.requeue(id, now));
  });
}

// one call to the mock provider for the admin view. no retries: staff can just
// press the button again
async function askProvider(fn) {
  const { providerUrl, call } = loadPaymentConfig();
  try {
    return await withTimeout((signal) => fn(createPaymentProvider(providerUrl), signal), call.timeoutMs);
  } catch (err) {
    if (err.status === 400) throw new InvalidProviderSettings();
    if (err.transient) throw new PaymentProviderUnavailable();
    throw err;
  }
}

// the mock's fault settings, and what it has recorded (one entry per idempotency
// key, with how many calls it got)
export async function getMockProvider(actor) {
  requireStaff(actor);
  return askProvider(async (provider, signal) => ({
    settings: await provider.getControl({ signal }),
    operations: await provider.listOperations({ signal }),
  }));
}

export async function setMockProvider(actor, body) {
  requireStaff(actor);
  // only these are passed on. the provider checks the values
  const { failRate, timeoutRate, declineRate, latencyMs } = body ?? {};
  return askProvider((provider, signal) =>
    provider.setControl({ failRate, timeoutRate, declineRate, latencyMs }, { signal })
  );
}
