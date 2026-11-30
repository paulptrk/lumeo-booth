// form values: idempotency keys, dates and the dev logins. no dom code here.

// the seeded dev accounts (seeds/seed.sql) share this password. it's for local
// testing only and is not a secret
export const DEV_PASSWORD = "dev-password-123";
export const DEV_CUSTOMER = "customer@lumeo.dev";

export function newKey() {
  // randomUUID only exists on https or localhost
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

const pad = (n) => String(n).padStart(2, "0");

// a date far in the future, so a race can't clash with real bookings
export function randomFarDate() {
  const between = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo));
  return `${between(2090, 2100)}-${pad(between(1, 13))}-${pad(between(1, 29))}`;
}

export function dateInDays(days) {
  const d = new Date(Date.now() + days * 86_400_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
