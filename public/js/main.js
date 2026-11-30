// entry point (loaded by index.html). starts each panel and wires them together:
// booking and racing refresh the bookings table. the panels don't import each other,
// apart from the race reusing the booking form's input.
//
//   api.js, session.js        talk to the server and hold the token (no dom code)
//   format.js, values.js      plain helpers (no dom code)
//   dom.js                    building elements safely
//   auth, booking, security,  one module per panel
//   race, bookings, admin,
//   log, health
//   views.js                  which sections show for a guest, customer or staff
//   pager.js                  previous / next for the long lists

import { initLog } from "./log.js";
import { initViews } from "./views.js";
import { initHealth } from "./health.js";
import { initAuth } from "./auth.js";
import { initBooking } from "./booking.js";
import { initRace } from "./race.js";
import { initBookings, loadBookings } from "./bookings.js";
import { initSecurity } from "./security.js";
import { initAdmin, resetProviderOnSignOut } from "./admin.js";

initLog(); // first, so it records every call after it
initViews();
initHealth();
initAuth({ beforeSignOut: resetProviderOnSignOut });
initSecurity();
initBookings();
initAdmin();
initBooking({ onBooked: loadBookings });
initRace({ onDone: loadBookings });
