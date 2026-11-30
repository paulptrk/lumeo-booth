import { Router } from "express";
import { pool } from "../db/pool.js";
import { isDraining } from "../lifecycle.js";

const router = Router();

// liveness: is the process working at all? checks nothing outside the process,
// so a db outage never makes the platform restart us (restarting can't fix the db)
router.get("/health/live", (req, res) => {
  res.json({ status: "alive" });
});

// readiness: can we take traffic right now? no while shutting down or when the
// db is unreachable. a 503 here takes us out of rotation but keeps us running.
// the payment provider isn't checked: its failures are handled by the outbox
async function readiness() {
  if (isDraining()) return { ready: false, status: "draining", db: null };
  try {
    await pool.query("SELECT 1");
    return { ready: true, status: "ready", db: "up" };
  } catch {
    return { ready: false, status: "db_unreachable", db: "down" };
  }
}

router.get("/health/ready", async (req, res) => {
  const { ready, status } = await readiness();
  res.status(ready ? 200 : 503).json({ status });
});

// the original check, kept so existing callers don't break. same answer as
// readiness, in the old shape
router.get("/health", async (req, res) => {
  const { ready, db } = await readiness();
  res.status(ready ? 200 : 503).json({ status: ready ? "ok" : "degraded", db: db ?? "up" });
});

export default router;
