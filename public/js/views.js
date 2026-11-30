// which sections each visitor sees: signed out gets the home page and sign in,
// a customer gets booking and their own bookings, staff get everything.
// an element says who it's for with data-show="guest", "customer" and/or "staff".
// this only changes what the page shows: the server still checks the token and
// the role in the database on every call, so hiding a section protects nothing

import * as session from "./session.js";

function viewFor(claims) {
  if (!claims) return "guest";
  return claims.role === "staff" ? "staff" : "customer";
}

function apply() {
  const view = viewFor(session.claims());
  document.body.dataset.view = view;
  for (const node of document.querySelectorAll("[data-show]")) {
    node.hidden = !node.dataset.show.split(" ").includes(view);
  }
}

export function initViews() {
  session.onChange(apply);
  apply();
}
