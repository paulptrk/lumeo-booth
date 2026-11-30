// panel: the bookings table with a cancel button per booking. the server decides
// what's in it: customers get their own bookings, staff get everyone's.

import * as api from "./api.js";
import * as session from "./session.js";
import { describe, money } from "./format.js";
import { $, el, messageRow } from "./dom.js";
import { createPager } from "./pager.js";

const COLUMNS = 10;
let pager;

// under the status: how long an unpaid booking has left, or why it was cancelled
function statusNote(b) {
  if (b.status === "cancelled") return b.cancellationReason ?? "";
  if (b.status !== "pending_payment" || !b.holdExpiresAt) return "";
  const seconds = Math.ceil((new Date(b.holdExpiresAt) - Date.now()) / 1000);
  if (seconds <= 0) return "hold expired";
  return `held ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function row(b) {
  const cancelButton = b.status === "cancelled" ? "" : el("button", { onclick: () => cancel(b.id) }, "Cancel");
  // status and cancel come first: the table is wider than its panel, and
  // whatever is on the right needs sideways scrolling to be seen
  return el("tr", { class: b.status === "cancelled" ? "row-cancelled" : "" },
    el("td", { class: "mono" }, b.id),
    el("td", {},
      el("span", { class: `pill status-${b.status}` }, b.status),
      el("div", { class: "note muted" }, statusNote(b))),
    el("td", {}, cancelButton),
    el("td", {}, b.eventDate),
    el("td", {}, b.boothId),
    el("td", { class: "mono customer-col" }, b.customerId),
    el("td", {}, b.backdropId),
    el("td", {}, b.package),
    el("td", { class: "location-col" }, b.eventLocation ?? "—"),
    el("td", { class: "money" }, money(b.depositCents)));
}

// a single message in place of the rows (and no page buttons)
function message(text, className) {
  pager.set([]);
  $("bookings").tBodies[0].replaceChildren(messageRow(COLUMNS, text, className));
}

export async function loadBookings() {
  if (!session.token()) return message("Sign in to see bookings.");

  const result = await api.listBookings();
  if (!Array.isArray(result.body)) return message(describe(result), "");
  if (!result.body.length) return message("No bookings yet.");
  pager.set(result.body);
}

async function cancel(id) {
  await api.cancelBooking(id);
  loadBookings();
}

// "live" reloads the table every few seconds, so status changes made by the
// server in the background (like a payment going through) show up on their own
const LIVE_MS = 3000;

export function initBookings() {
  pager = createPager($("bookings-pager"), {
    render: (items) => $("bookings").tBodies[0].replaceChildren(...items.map(row)),
  });
  $("refresh").onclick = loadBookings;
  session.onChange(() => {
    pager.reset();
    loadBookings();
  });
  setInterval(() => {
    if ($("live").checked && session.token() && document.visibilityState === "visible") loadBookings();
  }, LIVE_MS);
  loadBookings();
}
