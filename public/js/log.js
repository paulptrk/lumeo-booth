// panel: the request log. lists every (non-quiet) api call, newest first,
// 10 per page.

import { onRequest } from "./api.js";
import { describe } from "./format.js";
import { $, el, statusPill } from "./dom.js";
import { createPager } from "./pager.js";

const MAX_ENTRIES = 200;

function entry(result) {
  const summary = el("summary", {},
    statusPill(result.status),
    el("code", {}, `${result.method} ${result.path}`),
    result.replayed ? el("span", { class: "pill muted" }, "Idempotent-Replayed") : "",
    el("span", { class: "muted" }, describe(result)),
    el("span", { class: "muted" }, `${result.ms} ms`),
    result.requestId ? el("span", { class: "mono muted", title: "correlation id" }, result.requestId) : "");
  const keyLine = result.key ? `Idempotency-Key: ${result.key}\n` : "";
  const idLine = result.requestId ? `X-Request-Id: ${result.requestId}\n` : "";
  const headers = keyLine + idLine ? `${keyLine}${idLine}\n` : "";
  return el("details", {}, summary, el("pre", {}, headers + JSON.stringify(result.body, null, 2)));
}

export function initLog() {
  const log = $("log");
  // the entries are kept as elements, so one that's open stays open on a re-render
  let entries = [];
  const pager = createPager($("log-pager"), { render: (nodes) => log.replaceChildren(...nodes) });
  $("log-clear").onclick = () => {
    entries = [];
    pager.reset();
    pager.set(entries);
  };
  onRequest((result) => {
    entries = [entry(result), ...entries].slice(0, MAX_ENTRIES);
    pager.set(entries);
  });
}
