// panel: security checks for the demo. each button sends a request the server
// has to refuse (or allow), so you can show auth working live.

import * as api from "./api.js";
import * as session from "./session.js";
import { $, el, showResult } from "./dom.js";

const fromB64url = (s) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
const toB64url = (s) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// same token but the payload now says role: staff. the signature was made over the
// old payload, so it no longer matches and the server should answer 401
function forge(token) {
  const [header, payload, signature] = token.split(".");
  const claims = JSON.parse(fromB64url(payload));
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
}
