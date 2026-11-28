// panel: the bookings table with a cancel button per booking. the server decides
// what's in it: customers get their own bookings, staff get everyone's.

import * as api from "./api.js";
import * as session from "./session.js";
import { describe, money } from "./format.js";
import { $, el, messageRow } from "./dom.js";

const COLUMNS = 10;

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
  return el("tr", {},
    el("td", { class: "mono" }, b.id),
    el("td", { class: "mono" }, b.customerId),
    el("td", {}, b.boothId),
    el("td", {}, b.backdropId),
    el("td", {}, b.eventDate),
    el("td", {}, b.package),
    el("td", {}, b.eventLocation ?? "—"),
    el("td", {},
      el("span", { class: `pill status-${b.status}` }, b.status),
      el("div", { class: "note muted" }, statusNote(b))),
    el("td", {}, money(b.depositCents)),
    el("td", {}, cancelButton));
}

export async function loadBookings() {
  const body = $("bookings").tBodies[0];
  if (!session.token()) return body.replaceChildren(messageRow(COLUMNS, "Sign in to see bookings."));

  const result = await api.listBookings();
  if (!Array.isArray(result.body)) return body.replaceChildren(messageRow(COLUMNS, describe(result), ""));
  if (!result.body.length) return body.replaceChildren(messageRow(COLUMNS, "No bookings yet."));
  body.replaceChildren(...result.body.map(row));
}

async function cancel(id) {
  await api.cancelBooking(id);
  loadBookings();
}

// "live" reloads the table every few seconds, so status changes made by the
// server in the background (like a payment going through) show up on their own
const LIVE_MS = 3000;

export function initBookings() {
  $("refresh").onclick = loadBookings;
  session.onChange(loadBookings);
  setInterval(() => {
    if ($("live").checked && session.token() && document.visibilityState === "visible") loadBookings();
  }, LIVE_MS);
  loadBookings();
}
