// a pretend payment provider, so the worker has a real http service to call (and
// real timeouts to hit). runs as its own process (the mockpay container), see
// server.js. it isn't part of the booking api and the api never imports it.
//
// like a real provider it dedupes by Idempotency-Key: the first call with a key
// decides the result and stores it, and every later call with that key gets the
// same result back (and only bumps the `calls` count), so a retried charge is
// never charged twice. a key sent again with different details is refused (422),
// like real providers do. it keeps its records in its own table.
//
// faults can be switched on to see the worker cope:
//   failRate     answer 503 before doing anything (safe to retry)
//   timeoutRate  do the charge, then answer too late (the client times out not
//                knowing the charge went through: the case idempotency keys exist for)
//   declineRate  decline the card (a final answer, not retried)
//   latencyMs    wait this long before every answer

import crypto from "node:crypto";
import express from "express";

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS mockpay_operations (
    idempotency_key TEXT PRIMARY KEY,
    id              TEXT NOT NULL UNIQUE,
    kind            TEXT NOT NULL CHECK (kind IN ('charge', 'refund')),
    amount_cents    INTEGER NOT NULL,
    reference       TEXT,
    status          TEXT NOT NULL CHECK (status IN ('succeeded', 'declined')),
    calls           INTEGER NOT NULL DEFAULT 1,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;

const RATES = ["failRate", "timeoutRate", "declineRate"];
const MAX_LATENCY_MS = 10_000;

export function isValidSettings(s) {
  if (s === null || typeof s !== "object") return false;
  const rateOk = (v) => typeof v === "number" && v >= 0 && v <= 1;
  const latencyOk = (v) => Number.isInteger(v) && v >= 0 && v <= MAX_LATENCY_MS;
  return RATES.every((k) => rateOk(s[k])) && latencyOk(s.latencyMs);
}

export function settingsFromEnv(env = process.env) {
  const num = (value, fallback) => (value === undefined || value === "" ? fallback : Number(value));
  return {
    failRate: num(env.MOCKPAY_FAIL_RATE, 0),
    timeoutRate: num(env.MOCKPAY_TIMEOUT_RATE, 0),
    declineRate: num(env.MOCKPAY_DECLINE_RATE, 0),
    latencyMs: num(env.MOCKPAY_LATENCY_MS, 200),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toJson(row) {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    kind: row.kind,
    amountCents: row.amount_cents,
    reference: row.reference,
    status: row.status,
    calls: row.calls,
    createdAt: row.created_at,
  };
}

// db: a pg pool. hangMs: how late a "timeout" answer comes (longer than the client waits)
export function createMockProvider({ db, settings = settingsFromEnv(), random = Math.random, hangMs = 30_000 }) {
  const state = { ...settings };
  const app = express();
  app.use(express.json());

  // the first call with a key stores its result. later calls get that row back
  // (whatever `status` they'd have picked) with calls + 1
  async function record({ key, kind, amountCents, reference, status }) {
    const id = `${kind === "charge" ? "ch" : "re"}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const { rows } = await db.query(
      `INSERT INTO mockpay_operations (idempotency_key, id, kind, amount_cents, reference, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (idempotency_key) DO UPDATE SET calls = mockpay_operations.calls + 1
       RETURNING *`,
      [key, id, kind, amountCents, reference, status]
    );
    return rows[0];
  }

  function operation(kind) {
    return async (req, res) => {
      const key = req.get("Idempotency-Key");
      const { amountCents, reference = null, chargeId } = req.body ?? {};
      if (!key) return res.status(400).json({ error: "Idempotency-Key header is required" });
      if (!Number.isInteger(amountCents) || amountCents < 0) {
        return res.status(400).json({ error: "amountCents must be a whole number >= 0" });
      }
      if (kind === "refund") {
        const { rows } = await db.query(
          "SELECT 1 FROM mockpay_operations WHERE id = $1 AND kind = 'charge' AND status = 'succeeded'",
          [chargeId]
        );
        if (!rows.length) return res.status(404).json({ error: "no successful charge with that chargeId" });
      }

      await sleep(state.latencyMs);
      if (random() < state.failRate) return res.status(503).json({ error: "temporarily unavailable (injected)" });

      const declined = kind === "charge" && random() < state.declineRate;
      const target = kind === "refund" ? chargeId : reference;
      const op = await record({
        key,
        kind,
        amountCents,
        reference: target,
        status: declined ? "declined" : "succeeded",
      });
      // the record is from an earlier call with this key. it must be the same request
      if (op.kind !== kind || op.amount_cents !== amountCents || op.reference !== target) {
        return res.status(422).json({ error: "this Idempotency-Key was used for a different request" });
      }

      // done and stored, but the answer comes after the client has given up
      if (random() < state.timeoutRate) await sleep(hangMs);
      res.status(op.calls === 1 ? 201 : 200).json(toJson(op));
    };
  }

  app.post("/charges", operation("charge"));
  app.post("/refunds", operation("refund"));

  app.get("/operations", async (req, res) => {
    const { rows } = await db.query("SELECT * FROM mockpay_operations ORDER BY created_at DESC LIMIT 50");
    res.json(rows.map(toJson));
  });

  app.get("/control", (req, res) => res.json(state));
  app.put("/control", (req, res) => {
    if (!isValidSettings(req.body)) return res.status(400).json({ error: "invalid settings" });
    for (const k of [...RATES, "latencyMs"]) state[k] = req.body[k];
    res.json(state);
  });

  app.get("/health", (req, res) => res.json({ status: "ok" }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err.message);
    res.status(err.status && err.status < 500 ? err.status : 500).json({ error: "mock provider error" });
  });

  return app;
}
