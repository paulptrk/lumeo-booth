// panel: security checks for the demo. each button sends a request the server
// has to refuse (or allow), so you can show auth working live.

import * as api from "./api.js";
import * as session from "./session.js";
import { $, el, showResult } from "./dom.js";
import { DEV_CUSTOMER, DEV_PASSWORD } from "./values.js";

const fromB64url = (s) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
const toB64url = (s) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// same token but the payload now claims another user, with role: staff. the
// signature was made over the old payload, so it no longer matches and the server
// should answer 401. the user changes too, so even a staff token really is edited
function forge(token) {
  const [header, payload, signature] = token.split(".");
  const claims = JSON.parse(fromB64url(payload));
  claims.sub = String(claims.sub) === "1" ? "2" : "1";
  claims.role = "staff";
  return [header, toB64url(JSON.stringify(claims)), signature].join(".");
}

function needSignIn() {
  if (session.token()) return false;
  $("security-result").replaceChildren(el("span", { class: "muted" }, "sign in first"));
  return true;
}

export function initSecurity() {
  $("no-token").onclick = async () => {
    showResult($("security-result"), await api.listBookingsWith(null));
  };
  $("forged-token").onclick = async () => {
    if (needSignIn()) return;
    showResult($("security-result"), await api.listBookingsWith(forge(session.token())));
  };
  $("view-booking").onclick = async () => {
    if (needSignIn()) return;
    const result = await api.getBooking($("view-id").value.trim());
    showResult($("security-result"), result);
  };
  // logs in as the dev customer just for this one call: the page stays signed in
  // as you. someone else's booking should get 403
  $("view-as-customer").onclick = async () => {
    const login = await api.login(DEV_CUSTOMER, DEV_PASSWORD);
    if (!login.body?.token) return showResult($("security-result"), login);
    showResult($("security-result"), await api.getBookingWith($("view-id").value.trim(), login.body.token));
  };
}
