// panel: payments, for staff. shows each charge and refund with its outbox job,
// lets staff requeue a dead one, and switches faults on in the mock provider.
// it's only shown when the token says staff (js/views.js), but that's cosmetic:
// the server checks the role in the database on every /admin call

import * as api from "./api.js";
import * as session from "./session.js";
import { describe, money } from "./format.js";
import { $, el, messageRow, showResult } from "./dom.js";
import { createPager } from "./pager.js";

const COLUMNS = 9;
// a pending job tried this often is worth a look
const MANY_ATTEMPTS = 3;
const SETTINGS = ["failRate", "timeoutRate", "declineRate", "latencyMs"];
const HEALTHY = { failRate: 0, timeoutRate: 0, declineRate: 0, latencyMs: 200 };
const PRESETS = {
  healthy: HEALTHY,
  down: { ...HEALTHY, failRate: 1 },
  timeout: { ...HEALTHY, timeoutRate: 1 },
  decline: { ...HEALTHY, declineRate: 1 },
};
const PILL = { succeeded: "s2", pending: "s4", declined: "s5", voided: "muted" };

const isStaff = () => session.claims()?.role === "staff";
let pager;
// idempotency key -> how many calls the mock provider got with it
let calls = new Map();
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString() : "");

function jobText(job) {
  if (!job) return "—";
  const tries = `${job.attempts} ${job.attempts === 1 ? "try" : "tries"}`;
  if (job.status === "pending") return `pending, ${tries}${job.attempts ? `, next ${time(job.nextAttemptAt)}` : ""}`;
  return `${job.status}, ${tries}`;
}

// calls: how many times the provider was asked with this key (it acts only once)
function row(p, calls) {
  const job = p.job;
  const attention = job && (job.status === "dead" || (job.status === "pending" && job.attempts >= MANY_ATTEMPTS));
  const requeueButton = job?.status === "dead" ? el("button", { onclick: () => requeue(job.id) }, "Requeue") : "";
  return el("tr", {},
    el("td", { class: "mono" }, p.bookingId),
    el("td", {}, p.kind),
    el("td", {}, el("span", { class: `pill ${PILL[p.status]}` }, p.status)),
    el("td", {}, money(p.amountCents)),
    el("td", { class: "mono" }, p.idempotencyKey),
    el("td", { class: attention ? "bad" : "" }, jobText(job)),
    el("td", { class: "mono" }, calls ?? "—"),
    el("td", { class: "wrap" }, job?.lastError ?? ""),
    el("td", {}, requeueButton));
}

// a single message in place of the rows (and no page buttons)
function message(text, className) {
  pager.set([]);
  $("payments").tBodies[0].replaceChildren(messageRow(COLUMNS, text, className));
}

async function loadPayments() {
  if (!isStaff()) return;
  const [payments, mock] = await Promise.all([api.listPayments(), api.getMockProvider()]);
  if (!Array.isArray(payments.body)) return message(describe(payments), "");
  if (!payments.body.length) return message("No payments yet.");
  // the table still works if the provider can't be reached, just without call counts
  calls = new Map((mock.body?.operations ?? []).map((o) => [o.idempotencyKey, o.calls]));
  pager.set(payments.body);
}

async function requeue(id) {
  const result = await api.requeueJob(id);
  if (result.status !== 200) showResult($("mock-result"), result);
  loadPayments();
}

function showSettings(settings) {
  for (const name of SETTINGS) $(`mock-${name}`).value = settings[name];
}

// read only on sign-in, so the live refresh doesn't overwrite what's being typed
async function loadSettings() {
  if (!isStaff()) return;
  const result = await api.getMockProvider();
  if (result.status === 200) showSettings(result.body.settings);
  else showResult($("mock-result"), result);
}

async function applySettings(settings) {
  const result = await api.setMockProvider(settings);
  showResult($("mock-result"), result);
  if (result.status === 200) {
    showSettings(result.body);
    $("mock-result").append(" provider settings saved");
  }
}

function show() {
  pager.reset();
  $("mock-result").textContent = "";
  loadSettings();
  loadPayments();
}

// called just before staff sign out (see main.js): the failure buttons are for
// demos, and whoever signs in next (often the dev customer) should get a
// working provider. only staff may change it, so this has to happen while the
// staff token is still there. returns a note for the sign-out message, or ""
export async function resetProviderOnSignOut() {
  if (!isStaff()) return "";
  const result = await api.setMockProvider(HEALTHY);
  return result.status === 200 ? "payment provider set back to healthy" : "couldn't reset the payment provider";
}

export function initAdmin() {
  pager = createPager($("payments-pager"), {
    render: (items) => $("payments").tBodies[0].replaceChildren(...items.map((p) => row(p, calls.get(p.idempotencyKey)))),
  });
  $("mock-apply").onclick = () =>
    applySettings(Object.fromEntries(SETTINGS.map((name) => [name, Number($(`mock-${name}`).value)])));
  for (const button of document.querySelectorAll("[data-preset]")) {
    button.onclick = () => applySettings(PRESETS[button.dataset.preset]);
  }
  $("payments-refresh").onclick = loadPayments;
  session.onChange(show);
  setInterval(() => {
    if ($("live").checked && document.visibilityState === "visible") loadPayments();
  }, 3000);
  show();
}
