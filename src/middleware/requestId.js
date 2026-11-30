import { randomUUID } from "node:crypto";
import { log } from "../lib/log.js";

// an id a caller sends is kept only if it's short and plain, so it can't carry
// junk or fake log lines into our logs. anything else gets a new id
const VALID_ID = /^[\w.-]{1,64}$/;

// gives every request an id (req.id), returns it in the X-Request-Id header, and
// writes one log line per request when the response is sent. the error handler
// logs with the same id, so a failed request can be found from the header
export function requestId(req, res, next) {
  const sent = req.get("X-Request-Id");
  req.id = sent && VALID_ID.test(sent) ? sent : randomUUID();
  res.set("X-Request-Id", req.id);

  const start = Date.now();
  res.on("finish", () => {
    // health probes run every few seconds and would drown the real requests
    if (req.originalUrl.startsWith("/health")) return;
    log("info", {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl.split("?")[0],
      status: res.statusCode,
      ms: Date.now() - start,
      userId: req.user?.id,
    });
  });
  next();
}
