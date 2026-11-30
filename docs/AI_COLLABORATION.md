# AI Collaboration Log

Examples where the AI assistant was wrong or incomplete, and how it was fixed (SOEN 387 §6.2). Each entry has what the AI did, the prompt that called out the error, and a short explanation.

---

## 1. Id guard let oversized ids through (500 instead of 401/404)

**What the AI did:** For the `X-User-Id` bug, it added a guard that only checked the id was digits (`/^\d+$/`) before the database lookup, and wrote tests using `999999999`. Tests passed and the fix was reported as done.

**Prompt that called out the error:** "is it possible that the ai agent is so good that i have nothing to add to the ai log"

**What happened:** That question made the AI re-review its own fix. A 20-digit id like `99999999999999999999` passes the digits check but is too large for a Postgres BIGINT, so Postgres threw "value out of range" and the API returned a 500, on both `GET /bookings` and `GET /bookings/:id`. The tests missed it because the test id fit in a BIGINT. It was reproduced with curl (500), then fixed by checking the id is 1–19 digits and no larger than the BIGINT maximum, with a regression test for max BIGINT + 1. The AI had fixed the reported symptom but only tested one side of the type's limit.

---

## 2. Treated "a 400 error" as exactly status 400

**What the AI did:** Asked to validate booking ids and "return a 400 error" when validation fails, it hardcoded status 400 for the new `invalid_id` error. It did not check the existing error-to-status map first.

**Prompt that called out the error:** "i did not mean should return exaclly code 400. i meant it should return an approriate 400 level error. fix this mistake"

**What happened:** The request meant "an appropriate 4xx", not literally 400. The project already returns 422 for invalid values in an otherwise valid request (`invalid_event_date`, `invalid_package`) and uses 400 only for unparseable JSON, so a hardcoded 400 was inconsistent. The status was changed to 422, and a test now pins the code-to-status mapping. The AI resolved an ambiguous requirement silently instead of checking it against the existing error model.

---

## 3. Database credentials hard-coded in docker-compose.yml

**What the AI did:** When adding the app service to `docker-compose.yml`, it wrote the full database url with the username and password in plain text (`postgres://lumeo:lumeo@db:5432/lumeo`), duplicating the credentials already hard-coded for the `db` service. Its plan even justified it as "dev-only credentials already in compose, not secrets", and it committed the file that way.

**Prompt that called out the error:** "There is an issue with the docker compose yml. The creds for postgress are exposed. They should be env vars and not plain text in the docker compose"

**What happened:** The course requires no secrets in source (SOEN 387 §4), and a committed compose file is source. Calling the password "dev-only" was an excuse, not a reason, and copying it into a second place made it worse. The fix moved the user, password and database name (and the healthcheck's hard-coded user) into `POSTGRES_*` variables read from the gitignored `.env`, with no defaults so compose refuses to start if one is missing. `.env.example` gets a placeholder password.

---

## 4. Payment idempotency key could repeat after a database reset

**What the AI did:** It built each deposit charge's idempotency key from only the booking id (`charge-booking-1`). Its code comment said this was safe because the ids never change.

**Prompts that led to the fix (edited for clarity):** "Once the implementation is finished, highlight any weak points or potential flaws." Later: "We could fix some of the weak points if the fixes are small."

**What happened:** Booking ids start over when the database is reset. A payment provider that still remembered `charge-booking-1` could mistake a new charge for the old one and return the old result. The new booking could then be confirmed without a new charge.

The AI listed this as a weak point but first advised leaving it alone for a class project. Its reason was that resetting our database also clears the mock provider's records. That is true for our mock, but a real provider would keep its records.

After being asked to fix the small problems, the AI added a random part to each new key. The key is saved with the payment, so every retry still uses the same one.

This change needed one more safeguard. The key alone no longer stopped a booking from getting two deposit charges, so a database rule was added to allow only one (migration 007). The mock was also changed to reject a key reused with different payment details.

We found this problem by reviewing the design. We never saw it happen.

---

## 5. Business rules in the service layer, and services that knew about HTTP

**What the AI did:** Asked to set up the booking service, it put the business rules (booth must be active, date must be in the future, only the owner can see a booking) straight into the service functions, and the services threw errors that carried HTTP status codes.

**Prompt that called out the error (paraphrased):** "should these booking rules really live in the service functions? and why does the service know about status codes?"

**What happened:** They shouldn't. Rules spread across service functions are the anemic domain model the course warns about: the next use case has to remember to copy each check. And a service that knows status codes is tied to HTTP. The rules moved into a `Booking` domain class (`create`, `cancel`, `canBeViewedBy`), the errors became `DomainError` subclasses that only carry a code (`booth_unavailable`), and the error handler maps code to status with one table (`STATUS`). Files in `src/domain/` only import each other.

---

## 6. A unique index described as "pessimistic locking"

**What the AI did:** Asked to describe how we prevent double bookings for the proposal, it called the unique index on (booth, date) "pessimistic locking".

**Prompt that called out the error (paraphrased):** "the proposal feedback says the unique index isn't pessimistic locking. is that right? what are we actually doing?"

**What happened:** A unique constraint isn't a lock. Pessimistic locking means `SELECT ... FOR UPDATE` on a row that already exists, and when a booking is created there's no row yet to lock (or to put a version on, for optimistic locking). We now describe it correctly: the partial unique index `bookings_one_active_per_booth_date` decides the insert race, and the second insert gets a unique violation that the repository turns into a 409. We use a real pessimistic lock (`FOR UPDATE`) only where a row exists, when cancelling a booking. The AI used a familiar term that sounded right but named a different mechanism.

---

## 7. Temporary auth middleware applied to every route

**What the AI did:** Asked to protect the booking routes with a temporary user until JWT login existed, it mounted the middleware as `app.use(fakeAuth, bookingsRouter)`.

**Prompt that called out the error (paraphrased):** "why does a url that doesn't exist give 401 instead of 404?"

**What happened:** Mounted that way, the middleware ran for every request that reached it, not just `/bookings`, so a typo in a url looked like a login problem. It was changed to only run on the bookings router. The real JWT middleware that replaced it later kept that placement (`router.use(jwtAuth)` inside the bookings router), so public routes and unknown urls still behave correctly.

---

## 8. Idempotency replays that gave a different answer than the first attempt

**What the AI did:** It built `POST /bookings` with an `Idempotency-Key` that stored only the booking id. A replay returned 200 instead of the original 201, the key was optional, and when a booking failed (409) the whole transaction rolled back, key included. It even explained the rollback as a feature ("the key is clean again, so a retry works").

**Prompt that led to the fix (paraphrased):** "if a client retries with the same key, does it always get the same response back, even when the first attempt failed?"

**What happened:** It didn't. A replay should return the stored outcome with the same status and body, errors included, and the key is required. With our version one attempt could get a 409 and then a 201 on retry if the date freed up in between: two outcomes for one attempt. Migration 003 now stores the whole outcome (`{booking}` or `{error}`) as JSONB. Rule errors are saved and the transaction commits, using a savepoint because a unique violation aborts the whole transaction in Postgres. Replays return the original status plus `Idempotent-Replayed: true`, and a missing key is 422 `idempotency_key_required`. The tests hadn't caught it because they checked what the code did, not what a retry should get. The conformance suite then caught the code and spec disagreeing until `openapi.yaml` was updated too.

---
