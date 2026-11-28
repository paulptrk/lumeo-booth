// the payment worker process: every WORKER_POLL_MS it expires unpaid holds and
// sends the due outbox jobs. the logic is in services/paymentWorker.js.
// it's safe to run more than one

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pool } from "./db/pool.js";
import { loadPaymentConfig } from "./config.js";
import { createPaymentProvider } from "./gateways/paymentProvider.js";
import { expireHolds, processOutbox } from "./services/paymentWorker.js";

const config = loadPaymentConfig();
const provider = createPaymentProvider(config.providerUrl);
// touched after every good round. the compose healthcheck looks at its age, so a
// stuck worker shows as unhealthy
const heartbeat = process.env.WORKER_HEARTBEAT_FILE || path.join(os.tmpdir(), "lumeo-worker-heartbeat");
const log = (message) => console.log(`${new Date().toISOString()} ${message}`);

let stopping = false;
let wake = () => {};

// finish the round in progress, then stop
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    stopping = true;
    wake();
  });
}

const pause = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });

log(`payment worker started: provider ${config.providerUrl}, hold ${config.holdMinutes} min`);

while (!stopping) {
  try {
    await expireHolds(new Date(), { log });
    await processOutbox({ provider, config, log });
    fs.writeFileSync(heartbeat, new Date().toISOString());
  } catch (err) {
    // the db is probably down. try again next round
    log(`worker round failed: ${err.message}`);
  }
  if (!stopping) await pause(config.pollMs);
}

await pool.end();
log("payment worker stopped");
