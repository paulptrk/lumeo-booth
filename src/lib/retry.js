// timeout and retry with backoff for calls to another service (the payment
// provider). no express or sql here.
//
// an error with transient: true (a timeout, a dropped connection, a 5xx) is worth
// retrying. anything else (a 4xx, a bug) is thrown straight away, because the
// same request would just fail the same way again.

export class TimeoutError extends Error {
  constructor(ms) {
    super(`no answer within ${ms} ms`);
    this.name = "TimeoutError";
    this.transient = true;
  }
}

// exponential backoff with jitter: attempt 1 waits about baseMs, then 2x, 4x...
// up to capMs. the wait is somewhere between half and all of that, so many clients
// failing at the same moment don't all retry at the same moment too.
// random is passed in so tests get a fixed answer
export function backoffMs(attempt, { baseMs, capMs }, random = Math.random) {
  const ceiling = Math.min(capMs, baseMs * 2 ** (attempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

// runs fn(signal) and gives up after ms. the signal is aborted on timeout so fn
// can stop its request, but the timeout holds even if fn ignores it
export async function withTimeout(fn, ms) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(ms));
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// calls fn up to `attempts` times, each one with its own timeout, waiting a backoff
// between tries. fn gets the same arguments every time, so a retried payment
// sends the same idempotency key. throws the last error if every try fails
export async function callWithRetry(fn, { attempts, timeoutMs, baseMs, capMs, sleep = realSleep, random }) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTimeout(fn, timeoutMs);
    } catch (err) {
      if (!err.transient || attempt >= attempts) throw err;
      await sleep(backoffMs(attempt, { baseMs, capMs }, random));
    }
  }
}
