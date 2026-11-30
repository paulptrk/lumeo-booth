import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { pool } from "./db/pool.js";
import { isDraining, startDraining } from "./lifecycle.js";

// fail at startup, not at the first login, if the auth settings are missing
loadConfig();

const port = process.env.PORT || 3000;
// how long readiness says 503 before we stop taking connections, so the load
// balancer notices and stops sending new requests first
const DRAIN_DELAY_MS = Number(process.env.DRAIN_DELAY_MS ?? 3000);
// hard limit for the whole shutdown, so one stuck request can't block a deploy.
// keep it under the platform's kill timeout (docker-compose sets 30s)
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 20000);

const server = createApp().listen(port, () => {
  console.log(`lumeo-booth running on http://localhost:${port}`);
});

// graceful shutdown: fail readiness, wait, stop accepting new connections, let
// the requests already running finish, close the db pool, then exit
function shutdown(signal) {
  if (isDraining()) return;
  startDraining();
  console.log(`${signal}: draining, readiness is now 503`);

  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();

  setTimeout(() => {
    server.close(async () => {
      await pool.end().catch(() => {});
      console.log("all requests finished, exiting");
      process.exit(0);
    });
  }, DRAIN_DELAY_MS).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
