// starts the mock payment provider (see app.js). its table is made here, not by
// the api's migrations, because it plays a separate company's system
import { pool } from "../db/pool.js";
import { createMockProvider, SCHEMA, settingsFromEnv, isValidSettings } from "./app.js";

const port = process.env.MOCKPAY_PORT || 4000;
const settings = settingsFromEnv();
if (!isValidSettings(settings)) throw new Error("MOCKPAY_* settings are invalid: rates go from 0 to 1, latency 0 to 10000 ms");

// as the container's first process, node ignores docker's stop signal unless told
process.on("SIGTERM", () => process.exit(0));

await pool.query(SCHEMA);
createMockProvider({ db: pool, settings }).listen(port, () => {
  console.log(`mock payment provider on http://localhost:${port}`, settings);
});
