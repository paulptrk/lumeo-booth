# Lumeo Booth

Booking and deposit service for Lumeo photobooth rentals. Express + PostgreSQL.

**Live demo:** https://lumeo-booth-production.up.railway.app (deployed on Railway: the api, the payment worker, the mock payment provider and Postgres, each its own service. Redeploys on every push to `main`. Dev logins are the same as locally.)

- **Company:** Lumeo
- **Product:** Lumeo Booth, a back-end service for booking a photobooth (booth, backdrop and package) for an event date and paying its deposit
- **Founders:** Matthew Toledo, Jhann Quiambao, Paul Patrick Rabanal
- **SOEN 387**, Fall 2026

## Tech stack

- **Runtime:** Node.js 22, Express 5 (ES modules)
- **Database:** PostgreSQL 16, through `pg`, with numbered SQL migrations
- **Auth:** JWT (`jsonwebtoken`), passwords hashed with `bcrypt`
- **Contract:** OpenAPI 3 (`openapi.yaml`), served with Swagger UI and checked by an `ajv` conformance test
- **Tests:** Node's built-in test runner (`node:test`)
- **Deployment:** Docker and Docker Compose (app, payment worker, mock payment provider, database)
- **Front end:** one plain HTML/JS demo page, no framework or build step

## Features

- Browse active booths and backdrops, and check whether a booth is free on a date
- Book a booth for a date. Only one active booking per booth per date, enforced by the database so two simultaneous requests can't both get it
- Safe retries: `POST /bookings` takes an `Idempotency-Key`, and a retry returns the first attempt's result instead of booking twice
- Register and log in with a signed token. Customers see and cancel only their own bookings, and staff see all of them
- $150 deposit taken by a background worker through an outbox, from a separate mock payment provider. Each retry reuses the same idempotency key, so a customer is never charged twice
- 15-minute hold: an unpaid booking expires and frees the date. A payment that arrives after that is refunded automatically, and a declined card cancels the booking
- Timeout, retry and backoff on every payment call
- Staff payments view: every charge and refund with its job status, a requeue button for failed jobs, and controls that make the mock provider fail, time out or decline
- Published API contract with a conformance test, a documented error model and backward-compatible changes (see [Contract changes](#contract-changes))
- Concurrency demo script that fires simultaneous bookings at one booth and date

## Quick start (Docker)

Needs Docker Desktop. Node 22+ is also needed on your machine for `npm install`, the tests and the concurrency demo script (the app itself runs in the container).

```bash
npm install
cp .env.example .env   # then set your own POSTGRES_PASSWORD (and the same one in DATABASE_URL) and JWT_SECRET
npm run up             # builds the image, starts db + app, applies migrations on startup
npm run seed:docker    # sample booths, backdrops and dev users (run once, safe to repeat)
```

Check it works: `GET http://localhost:3000/health` should return `{"status":"ok","db":"up"}`. Stop with `npm run down`, which stops the containers (data stays in the `pgdata` volume).

This starts four containers: `app` (the api), `worker` (payments and hold expiry), `mockpay` (a pretend payment provider) and `db`. All four should be `healthy` in `docker compose ps`.

- The app container needs port 3000. Stop `npm run dev` first, or the two will clash.
- Inside the compose network the app reaches the database at `db:5432`. From your machine it is `localhost:5433` (what `.env` uses for `npm run dev` and `npm test`).
- The image runs as a non-root user with `NODE_ENV=production` and does not contain `.env`. The database user, password and name come from your `.env` (`POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`); compose refuses to start if they're missing, and there are no passwords in `docker-compose.yml`.
- Pick your own password in `.env` before the first `npm run up`. Postgres only reads it when the `pgdata` volume is first created, so changing it later needs `docker compose down -v` (this deletes the data) or an `ALTER USER`.
- Migrations run every time the container starts and only apply new files. If the database isn't ready yet the container exits and restarts until it is.

## Demos and tests

With the stack running (`npm run up`) and seeded (`npm run seed:docker`):

| What | How | Needs |
|---|---|---|
| Click-through demo page | open http://localhost:3000 | stack up and seeded |
| API contract page (Swagger UI) | open http://localhost:3000/docs | stack up |
| Concurrency proof | `npm run demo:concurrency` | stack up and seeded, `npm install` |
| All tests, including the conformance test | `npm test` | db up (`npm run up` or `npm run db:up`), `npm install`, `.env` |

### Demo front end

A plain page in [public/](public/): `index.html` (markup), `styles.css`, and ES modules in `js/` (`api.js` and `session.js` talk to the server, one module per panel, `main.js` wires them up). No build step, no libraries. It's for testing the api by hand. What it shows depends on who is signed in: signed out, a short home page and the sign-in form; a customer, booking and **My bookings**; staff, everything below. Hiding a section protects nothing, since the server checks every call:

- **Sign in:** the dev customer and staff buttons fill in the form (then press Log in), or log in / register any email. While signed in, a "signed in" box replaces the form; log out to switch accounts. The page keeps the JWT for the browser tab and shows the user id and role it claims.
- **Book a booth** with a visible `Idempotency-Key`. Clicking Book again with the same key shows a replay; changing the body but keeping the key shows `idempotency_key_reused`. "Check availability" calls the availability endpoint.
- **Security checks** (staff): **No token** and **Forged token** get 401, and **View as dev customer** opens a booking with the dev customer's token to show 403 for someone else's booking.
- **Race for one date** (staff) fires N bookings at once (different keys or the same key) and shows the statuses. Browsers open at most 6 connections per site, so `npm run demo:concurrency` remains the real proof.
- **My bookings** / **All bookings** lists what the server lets you see (customers their own, staff everything), 10 per page, with a Cancel button. Cancelled bookings are greyed out, with the reason under the status.
- **Deposits and refunds** (staff): every charge and refund with its outbox job, 10 per page, a **Requeue** button for dead jobs, and **Simulate the payment provider** buttons that make the mock provider fail, time out or decline. Signing out as staff sets the provider back to healthy, so a customer signing in next isn't stuck with a failure left on. It's a front-end convenience: a second tab still signed in as staff can change it at any time. See [Payments](#payments).
- **Request log** (staff) shows every call with its status, error code and `Idempotent-Replayed` header.

The page only calls the public api, so every rule is still enforced by the server.

### Concurrency demo

```bash
npm run demo:concurrency
```

It fires 10 `POST /bookings` at once for the same booth and date and expects exactly one `201` and nine `409 booth_unavailable`. It then sends the same request with one `Idempotency-Key` 10 times at once and expects ten `201`s with the same booking: one created it and nine are replays (marked `Idempotent-Replayed: true`). It also checks the database holds one booking, exits non-zero on any mismatch, and cancels its demo bookings afterwards. The reason it holds is explained at the top of [scripts/concurrency-demo.js](scripts/concurrency-demo.js): the unique partial index decides, not a check before the insert.

### Tests

`npm test` (node's built-in test runner). Domain, retry and provider client tests need no database. The service and contract tests need postgres running and create and delete their own test users. `test/contract/conformance.test.js` calls every endpoint and checks each response against `openapi.yaml`, and fails if a route exists in Express but not in the spec.

## Useful Docker commands

Run these from the project folder. The services are called `app` (the api) and `db` (postgres).

| Command | What it does |
|---|---|
| `docker compose ps` | Lists the containers and their state. `app` and `db` should both say `healthy`. |
| `docker compose logs -f app` | Follows the api's log live (Ctrl+C stops following, not the app). One JSON line per request (method, path, status, ms, `requestId`, `userId`) and one for each server error, with its stack. Also shows the migrations on startup. Add `--tail 50` to start from the last 50 lines. |
| `docker compose logs app \| grep <request id>` | Finds the log lines for one request. Every response has an `X-Request-Id` header (send your own to choose it, e.g. `curl -i -H 'X-Request-Id: demo-1' localhost:3000/booths`). |
| `docker compose logs -f worker` | Follows the payment worker: one line per payment result, failed try and expired hold. |
| `docker compose logs db` | The database's log. |
| `docker compose stop worker` / `start worker` | Pauses and resumes payments and hold expiry. Queued jobs wait in the outbox. |
| `docker compose restart app` | Restarts only the api. The data and the database are untouched. |
| `docker compose up -d --build app` | Rebuilds the image after you change code and replaces the running api. (`npm run up` does this for both services.) |
| `docker compose exec app sh` | Opens a shell inside the running api container (type `exit` to leave). `whoami` there shows `node`, not root. |
| `docker compose exec db sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB'` | Opens a SQL prompt on the database, for example `select id, event_date, status from bookings order by id desc limit 5;`. Type `\q` to leave. |
| `docker compose exec db sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB -c "select count(*) from bookings"'` | Runs one SQL statement and prints the result. |
| `docker inspect -f '{{.State.Health.Status}}' lumeo-booth-app-1` | Prints the app's health (`healthy`, `unhealthy` or `starting`), the same check as `/health/ready`. |
| `docker compose down` | Stops and removes the containers. **Keeps the data** (`npm run down` is the same). |
| `docker compose down -v` | Same, but also **deletes the database volume**. Use it for a clean start; the next `npm run up` builds an empty database, so run `npm run seed:docker` again. |
| `docker compose config` | Prints the compose file with your `.env` values filled in. A good way to see why compose refuses to start (a missing `POSTGRES_PASSWORD` or `JWT_SECRET` is reported here). It prints your real secrets, so don't paste its output anywhere or run it while sharing your screen. |

## Run without Docker for the app

Runs only postgres in Docker and the api on your machine, with auto-restart on code changes.

```bash
npm install
cp .env.example .env   # same .env as above
npm run db:up          # starts postgres in docker
npm run migrate
npm run seed
npm run dev            # http://localhost:3000
npm run mockpay        # in a second terminal: the payment provider on :4000
npm run worker         # in a third: sends payments and expires holds
```

Don't run these next to the Docker `worker`: both would take jobs from the same database. `docker compose stop worker app` first.

## API

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/booths` | no | active booths |
| GET | `/backdrops` | no | active backdrops |
| GET | `/booths/:id/availability?date=YYYY-MM-DD` | no | display only, the real check is on insert |
| POST | `/bookings` | yes | requires an `Idempotency-Key` header. 201 created, 409 taken. A retry with the same key gets the first attempt's status and body back (errors too) |
| GET | `/bookings` | yes | customers get their own, staff get all |
| GET | `/bookings/:id` | yes | owner or staff |
| PATCH | `/bookings/:id/cancel` | yes | owner or staff |
| POST | `/auth/login` | no | `{email, password}`. 200 `{token}`, 401 wrong email or password, 422 missing or malformed fields |
| POST | `/auth/register` | no | `{email, password}`. 201 `{token}`, 409 email taken, 422 bad email or password. Always creates a customer |
| GET | `/admin/payments` | staff | up to 100 charges and refunds with their outbox jobs, unfinished first |
| POST | `/admin/outbox/:id/requeue` | staff | send a `dead` job again with the same key, 409 if it isn't dead |
| GET, PUT | `/admin/mock-provider` | staff | read the mock provider's records, set its faults. 502 if it's down |
| GET | `/health/live` | no | liveness: `{"status":"alive"}` while the process runs. Checks nothing outside the process, so a db outage never fails it (a platform restarts on failure) |
| GET | `/health/ready` | no | readiness: `{"status":"ready"}`, or 503 with `draining` (shutting down) or `db_unreachable`. A platform stops sending traffic on 503 instead of restarting |
| GET | `/health` | no | the older check, kept for existing callers: same answer as `/health/ready` as `{"status":"ok","db":"up"}`, 503 when not ready |
| GET | `/docs` | no | Swagger UI |
| GET | `/openapi.yaml` | no | the raw spec |

POST body: `{ "boothId", "backdropId", "eventDate", "package" }`, plus an optional `"eventLocation"` (see below)

**API contract:** [openapi.yaml](openapi.yaml) is the source of truth. With the server running, browse it at http://localhost:3000/docs (Swagger UI, use "Authorize" and paste a token from `POST /auth/login`) or fetch the raw file from http://localhost:3000/openapi.yaml.

**Auth:** `POST /auth/register` (always creates a customer) and `POST /auth/login` return a signed JWT. Send it as `Authorization: Bearer <token>` on every `/bookings` route. `src/middleware/jwtAuth.js` checks the token and loads the user from the `users` table, so the role (customer or staff) comes from `users.role`, never from the request or the token. A missing, invalid or expired token returns 401 `unauthenticated`. `JWT_SECRET` (32+ characters) must be set in `.env`.

Dev logins created by the seed: `customer@lumeo.dev` and `staff@lumeo.dev`, password `dev-password-123`.

## Payments

Creating a booking queues its $150 deposit. The booking is `pending_payment` until the charge goes through.

```
POST /bookings  --one transaction-->  booking (held 15 min) + payment + outbox job
worker          --lease the job-->    mock provider (timeout, retries, same Idempotency-Key)
worker          --lock the booking--> record the answer
```

| What happens | Result |
|---|---|
| The charge succeeds in time | booking `confirmed` |
| The card is declined | booking `cancelled`, `payment_declined` |
| Not paid within 15 minutes | the worker cancels it, `hold_expired`, and the date is free again |
| The charge succeeds after the hold ran out or after a cancel | booking stays `cancelled` and a refund is queued |
| Cancelled or expired before the charge was ever sent | the charge is `voided`, nothing is taken |

- **Outbox.** The job is saved in the same transaction as the booking, so there's never a booking without its charge, or a charge for a booking that wasn't saved. `POST /bookings` never calls the provider.
- **No double charges.** Each payment's idempotency key is made once, saved with it and sent on every try. A charge's key is `charge-booking-<id>-<random>` (the random part stops a reset database reusing a key), and its refund's is `refund-of-<that key>`. The mock refuses a key that comes back with different details.
- **Timeout and backoff.** One provider call is up to 3 tries, each cut off after 2 s, with a growing wait between them. If all fail, the job runs again later: about 5 s, 10 s, 20 s and so on, at most 5 minutes apart.
- **Never giving up on an unknown result.** Timeouts and 5xx answers are retried without limit, because the charge may have gone through and asking again is the only way to know. So are 401, 403 and 404, which usually mean the setup is wrong. A job is `dead` only when the provider rejects the request itself (another 4xx, such as 400 or 422). Staff can requeue it.
- **Crashes and several workers.** A worker takes a job with a 30 s lease (`FOR UPDATE SKIP LOCKED`). If it dies, the job comes back when the lease runs out.
- **Races.** Cancel, the expiry sweep and recording a payment all lock the booking row, so they take turns.

### Refund policy

**Deposits are non-refundable once a booking is confirmed**, whether the customer or staff cancels it. Any exception is handled outside this system.

A payment that arrives for a booking that was never confirmed (cancelled or expired first, even while the charge was on its way) is refunded automatically.

### Demo a late payment and refund

1. Set `HOLD_MINUTES=1` in `.env`, then `npm run up`.
2. Open http://localhost:3000, sign in as staff, and click **Times out** in the Payments panel. The provider now charges but answers too late.
3. Book a booth. The job's tries go up while the booking stays `pending_payment`.
4. After a minute the booking shows `cancelled`, `hold_expired`.
5. Click **Provider healthy**. At the next try (up to a minute or so later) the charge shows `succeeded` and a refund appears and succeeds. **Provider calls** is above 1 for the charge, and there's only one charge.

The settings are listed in [.env.example](.env.example). Inside Docker only `HOLD_MINUTES` and `PAYMENT_TIMEOUT_MS` are passed through from `.env`.

### Limits

This is a demo of the flow, not a production payment system:

- There's no card or checkout step. The deposit is charged automatically.
- "Too late" is judged by when the worker learns of the charge, so a charge made in time but confirmed after the hold ran out is refunded.
- There are no provider webhooks and no reconciliation against the provider's records.
- Nothing alerts anyone about dead or long-retrying jobs. They're only visible in the admin panel (in red) and the worker log.
- Retries have no end date. This relies on the provider remembering every idempotency key, which the mock does. Real providers may drop old keys, so a real integration would have to look the payment up before retrying an old one.
- If the provider or the worker is down, bookings still unpaid when their hold runs out are cancelled.
- The worker waits for a whole batch of jobs before starting the next one or checking for expired holds, so a slow provider delays both. This hasn't been load tested.
- The worker healthcheck only shows that rounds are finishing. Docker doesn't restart an unhealthy container, and failing payments don't make it unhealthy.
- The admin list stops at 100 payments, with no paging.
- The mock provider has no authentication (Docker doesn't publish its port) and uses the app's database login. Any staff account can change its faults through `/admin`.

## Contract changes

### 1.2.0: payments

- `Booking` has two new nullable fields, `holdExpiresAt` and `cancellationReason`. Neither is in `required`, because a replay of an older booking doesn't have them.
- New staff-only `/admin` endpoints, and three new error codes that only they return.
- The request and status values of `POST /bookings` are unchanged. What's new is behaviour: a `pending_payment` booking now moves to `confirmed` or `cancelled` on its own, so a client shouldn't assume it stays pending. A replay still returns the stored first response.
- Migration `007_one_charge_per_booking.sql` adds a unique index.
- Migration `006_payments.sql` only adds nullable columns and new tables. It also gives older pending bookings a hold of 15 minutes from when they were made, so **the first sweep cancels them**.


### 1.1.0: `eventLocation` on bookings

Bookings can now have an event location (the address or venue), text of at most 200 characters.

- **Request:** `POST /bookings` takes an optional `eventLocation`. It's trimmed, and a blank one counts as not given. Over 200 characters or not a string is 422 `invalid_event_location`.
- **Response:** every booking has a new `eventLocation` field, a string or `null`.

It's backward-compatible (additive only):

- The field is optional in the request, so old clients that never send it still get exactly the same behaviour.
- The response only gains a nullable field. Nothing was renamed, removed or made stricter, and clients ignore fields they don't know.
- The database change is migration `004_add_event_location.sql`, which adds a nullable `event_location` column. Old rows just have `NULL`, and old code that doesn't know the column keeps working.
- `eventLocation` isn't in the response's `required` list, because an idempotency replay of a booking made before the change returns the stored body, which doesn't have the field.

The idempotency hash includes the location, so reusing a key with a different location is 422 `idempotency_key_reused`. When no location is given the hash is the same 4 fields as before, so retrying an old request still matches its stored key.

## Project structure

```
src/
  routes/        interface: read the request, call a service, send the response
  middleware/    interface: auth, error code -> http status
  services/      use cases: idempotency, transactions, the payment worker's steps, return plain objects (DTOs)
  domain/        business rules as methods on objects. only imports other domain files (no express, no sql)
  repositories/  data source: sql, turns rows into domain objects and back
  db/            postgres connection pool
  gateways/      clients for outside services (the payment provider)
  lib/           timeout and retry with backoff
  mockProvider/  the pretend payment provider, a separate process
  worker.js      the payment worker process
migrations/      numbered .sql files, run in order by `npm run migrate`
seeds/           sample booths, backdrops and two dev users
scripts/         migrate, seed and the concurrency demo
public/          the demo front end
test/            domain, service, gateway, middleware and contract tests
openapi.yaml     the api contract (served at /docs)
```

Dependencies point inward: routes and repositories can import from `domain/`, but `domain/` never imports anything from outside `domain/`.

To change the schema, add a new numbered file in `migrations/` (e.g. `003_...sql`). Don't edit one that's already been applied.

Errors: throw a `DomainError` subclass (from `src/domain/errors.js`) with a `code`. Services never set http status codes. The `STATUS` map in `src/middleware/errorHandler.js` turns the code into a status.

## AI collaboration log

[docs/AI_COLLABORATION.md](docs/AI_COLLABORATION.md) tracks where the AI assistant was wrong, incomplete or insecure and how it was fixed (course report requirement).
