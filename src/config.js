// reads and validates the settings the auth code needs from the environment.
// takes the env object as an argument so tests don't have to touch process.env.

const MIN_SECRET_LENGTH = 32;

export function loadConfig(env = process.env) {
  const jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error("JWT_SECRET is not set. Add it to .env (see .env.example)");
  }
  // an HS256 secret is a shared key: a short one can be brute-forced and then
  // anyone can forge a token
  if (jwtSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters (try: openssl rand -base64 48)`);
  }
  return { jwtSecret };
}

// settings for deposits and the payment worker. all have defaults, so only set
// the ones you want to change (a short HOLD_MINUTES is handy for demos)
export function loadPaymentConfig(env = process.env) {
  const number = (name, fallback, { min = 1 } = {}) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min) throw new Error(`${name} must be a number >= ${min}`);
    return value;
  };

  const config = {
    holdMinutes: number("HOLD_MINUTES", 15),
    providerUrl: env.MOCKPAY_URL || "http://localhost:4000",
    pollMs: number("WORKER_POLL_MS", 1000),
    // one provider call: up to 3 tries, each cut off after the timeout
    call: { attempts: 3, timeoutMs: number("PAYMENT_TIMEOUT_MS", 2000), baseMs: 200, capMs: 2000 },
    // a job whose call failed every try is retried later by the outbox, further
    // apart each time up to capMs. there's no attempt limit: after a timeout,
    // asking again is the only way to find out whether the money moved
    job: { baseMs: 5000, capMs: 5 * 60_000 },
    leaseMs: 30_000,
  };

  // the lease must outlast a whole call (every try timing out, plus the waits in
  // between), or a second worker could pick the job up while the first is still on it
  const { attempts, timeoutMs, capMs } = config.call;
  const worstCallMs = attempts * timeoutMs + (attempts - 1) * capMs;
  if (config.leaseMs <= worstCallMs) {
    throw new Error(`PAYMENT_TIMEOUT_MS is too long: a call could take ${worstCallMs} ms, the lease is ${config.leaseMs} ms`);
  }
  return config;
}
