// http client for the payment provider (the mock one in src/mockProvider). no
// business rules here: it sends the request and turns the answer into a plain
// result, or throws a ProviderError that says whether a retry could help.
// the caller (the worker) adds the timeout and the retries, see src/lib/retry.js

export class ProviderError extends Error {
  constructor(message, { transient, status = null }) {
    super(message);
    this.name = "ProviderError";
    this.transient = transient;
    this.status = status;
  }
}

const RETRYABLE = [401, 403, 404, 408, 429];

// null when it isn't json (a proxy's html error page, an empty body)
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createPaymentProvider(baseUrl) {
  async function send(method, path, { body, idempotencyKey, signal } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

    let res;
    let text;
    try {
      res = await fetch(baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
      text = await res.text();
    } catch (err) {
      // refused, dns, reset while reading the answer... we don't know whether the
      // provider acted on it, so it has to be retried
      throw new ProviderError(`provider unreachable: ${err.cause?.code ?? err.message}`, { transient: true });
    }

    const json = parseJson(text);
    if (res.ok) {
      // a garbled success tells us nothing about what happened: ask again
      if (json === null) throw new ProviderError("provider sent an unreadable answer", { transient: true });
      return json;
    }
    // 5xx, 408 and 429 are the provider's trouble and may pass. 401, 403 and 404
    // usually mean our setup is wrong (credentials, url), which gets fixed without
    // touching the job. other 4xx mean this request is wrong and will stay wrong
    const transient = res.status >= 500 || RETRYABLE.includes(res.status);
    throw new ProviderError(`provider answered ${res.status}: ${json?.error ?? text.slice(0, 200)}`, {
      transient,
      status: res.status,
    });
  }

  return {
    // resolves to { id, status: "succeeded" | "declined", ... }
    charge: ({ idempotencyKey, amountCents, reference }, { signal } = {}) =>
      send("POST", "/charges", { body: { amountCents, reference }, idempotencyKey, signal }),

    refund: ({ idempotencyKey, chargeId, amountCents }, { signal } = {}) =>
      send("POST", "/refunds", { body: { chargeId, amountCents }, idempotencyKey, signal }),

    // for the admin view: the mock's fault settings and what it has recorded
    getControl: ({ signal } = {}) => send("GET", "/control", { signal }),
    setControl: (settings, { signal } = {}) => send("PUT", "/control", { body: settings, signal }),
    listOperations: ({ signal } = {}) => send("GET", "/operations", { signal }),
  };
}
