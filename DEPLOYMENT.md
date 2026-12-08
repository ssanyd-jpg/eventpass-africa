# Deploying Chaap

The schema is Postgres-only (`prisma/schema.prisma` — SQLite was only ever
a local-dev placeholder, retired once a real database existed). Local dev
and production both point at Neon Postgres now; this document covers the
Vercel + Neon setup and the optional providers (Vercel Blob for photos,
email/SMS, mobile money) that unlock features currently running in
simulated/fallback mode.

## 1. Neon Postgres (already provisioned for this project)

1. Neon dashboard → **Connection Details** has two connection strings:
   - **Pooled** → `DATABASE_URL` (what the app uses at runtime).
   - **Direct/unpooled** → `DIRECT_URL` (what Prisma migrations use — pooled connections don't support the session-level locking migrations need).
2. `binaryTargets = ["native", "rhel-openssl-3.0.x"]` is already set on the
   Prisma client generator — this matters specifically for Vercel's
   serverless runtime; without it, deploys can fail at request time with a
   "query engine not found" error even though the build succeeds.
3. Tests need their **own** Postgres database, never this one — see
   `TEST_DATABASE_URL` in `.env.example`. `npm test` runs `prisma db push
   --accept-data-loss` against it on every run, which would wipe real data
   if pointed at the dev/pilot database. A second free Neon **branch**
   (Neon dashboard → Branches → create from main) is the easiest way to get
   an isolated, disposable one.
4. `npm run test:e2e` runs the Playwright end-to-end suite (`e2e/`) against
   a real `next dev` server the Playwright config starts automatically. It
   needs a **third** dedicated Neon branch (never `DATABASE_URL` or
   `TEST_DATABASE_URL`) — see `.env.e2e` in `.env.example` and
   `e2e/README.md` for the one-time migrate+seed setup and why this branch
   stays persistently seeded rather than wiped per run like
   `TEST_DATABASE_URL`.

If starting a new environment from scratch instead of using the one
already set up: create a free project at neon.tech, copy the two
connection strings above into `.env`, then run:

```bash
npx prisma migrate dev --name init
npx prisma db seed         # optional — loads demo events/accounts
```

## Database Safety

**Never pass the live `DATABASE_URL` (or `DIRECT_URL`) as a
`--shadow-database-url`** to any Prisma command. Prisma's shadow-database
workflow drops and recreates whatever database it's pointed at from scratch
to compute a schema diff — aimed at a real database instead of a scratch
one, this silently wipes every row and table in it, with no confirmation
prompt. This happened for real once already: `prisma migrate diff
--shadow-database-url $DATABASE_URL` (meant to preview a pending migration)
was run against the live `neondb` database, resetting it to empty.

1. **Never pass `DATABASE_URL`/`DIRECT_URL` to `--shadow-database-url`**, or
   to any other flag documented as a scratch/shadow target, on any Prisma
   command (`migrate diff`, `migrate dev`, `db push`, etc.).
2. **Always use a separate, disposable database for shadow operations** —
   `TEST_DATABASE_URL` (see §1 above) or a throwaway Neon branch created
   just for the diff, never the dev or production database.
3. **If data loss happens anyway**, the recovery procedure is:

   ```bash
   # 1. Baseline every migration that already matches the live schema —
   #    this only records history in _prisma_migrations, it never re-runs
   #    any SQL, so it's safe exactly when the schema already matches.
   for m in $(ls prisma/migrations | grep -v migration_lock.toml); do
     npx prisma migrate resolve --applied "$m"
   done
   # 2. Apply anything genuinely new (a migration written but not yet run).
   npx prisma migrate deploy
   # 3. Restore demo/seed data — real user data beyond the seed is only
   #    recoverable via Neon's point-in-time restore/branch history, if any.
   npx prisma db seed
   ```

   Run `npx prisma migrate status` first to confirm which migrations the
   live schema actually matches before baselining — resolving a migration
   as "applied" when its SQL never really ran leaves the schema silently
   out of sync with no error.

**IP allowlisting must be kept in sync with Vercel's published ranges** — if
enabled (see "Database IP Security" below), a connection from any IP not on
the list is refused outright, including a legitimate one after Vercel
rotates or adds ranges. Subscribe to the Vercel changelog
(vercel.com/changelog) for notices of infrastructure/network changes, and
re-check vercel.com/docs/infrastructure/networks against the Neon allowlist
periodically — don't assume the ranges are static.

## Database IP Security

By default Neon accepts connections from any IP, which is fine during
development but is worth locking down before real traffic and real user
data are on the line.

1. **Enable Neon IP allowlisting**: console.neon.tech → your project →
   **Settings** → **IP Allow List** → add the IP ranges below.
2. **Add Vercel's serverless function IP ranges** — Vercel publishes its
   current ranges at vercel.com/docs/infrastructure/networks; add every
   range listed there so deployed functions (where `DATABASE_URL` is used
   at runtime) can still reach Neon.
3. **Also allowlist the developer's local IP**, so `npx prisma migrate dev`,
   `db push`, and `db seed` keep working from a local machine.
4. **Warning**: once IP allowlisting is enabled, any connection from an
   unlisted IP is refused — including local development, if the local IP
   isn't on the list, and including Vercel itself if its ranges change and
   the allowlist isn't updated (see the note at the end of the Database
   Safety section above).
5. **Recommendation**: enable this before the first live event, not while
   still actively developing — an allowlist that has to be updated every
   time a developer's IP changes (home, office, mobile hotspot) is friction
   that isn't worth paying until real data is at stake.

## 2. Deploy to Vercel

1. Push this repo to GitHub and import it in Vercel.
2. Add environment variables (Project Settings → Environment Variables):

   | Variable | Required | Notes |
   |---|---|---|
   | `DATABASE_URL` | Yes | Neon pooled connection string |
   | `DIRECT_URL` | Yes | Neon direct connection string |
   | `NEXTAUTH_SECRET` | Yes | Generate with `openssl rand -base64 32` |
   | `NEXTAUTH_URL` | Yes | Your production URL, e.g. `https://your-app.vercel.app` |
   | `BLOB_READ_WRITE_TOKEN` | No | Enables real event photo uploads — see §3 |
   | `RESEND_API_KEY` | No | Enables real email delivery — see §4 |
   | `CHAAP_FROM_EMAIL` | No | Sender address for real email (default: `noreply@chaap-africa.com`) — see §4 |
   | `AT_API_KEY` / `AT_USERNAME` | No | Enables real SMS delivery via Africa's Talking — both required together, see §4 |
   | `AT_SENDER_ID` | No | SMS "from" field — `CHAAP`, the registered Sender ID for Tanzania, see §4 |
   | `AT_WHATSAPP_USERNAME` / `AT_WHATSAPP_SHORTCODE` | No | Enables real WhatsApp delivery via Africa's Talking (with `AT_API_KEY`) — see §4 |
   | `AT_USSD_SECRET` | No | Enables the USSD endpoint (`/api/ussd`) for feature-phone attendees — without it every request is rejected. See §8 |
   | `CRON_SECRET` | No | Required to enable the 24h event-reminder Vercel Cron job — see §6 |
   | `AIRPAY_MERCHANT_ID` / `AIRPAY_CLIENT_ID` / `AIRPAY_CLIENT_SECRET` / `AIRPAY_USERNAME` / `AIRPAY_PASSWORD` / `AIRPAY_SECRET` / `AIRPAY_MERCHANT_DOMAIN` | No | Enables real mobile money charging via Airpay Tanzania — see §5 |
   | `TICKET_QR_ROTATION_SECRET` | No | Enables the rotating in-app ticket QR, per-event opt-in via `Event.rotatingQrEnabled` — see `src/lib/ticket-rotation.ts`. Without it, every ticket QR is the plain static code, unchanged from before this feature existed |

3. Deploy. `npm run build` runs the same way it does locally.

## 3. Photo uploads (optional)

Without configuration, event photos stay as the `picsum.photos` placeholder
used today. To enable real uploads: in the Vercel dashboard, add a Blob
store to the project (Storage tab) — this automatically injects
`BLOB_READ_WRITE_TOKEN`. Nothing else to configure; `/api/upload` and the
event edit page's photo uploader already check for this token.

## 4. Email / SMS / WhatsApp

Real delivery is wired in: `src/lib/notifications.ts`'s `sendNotification()`
— the single choke point every caller (checkout, password reset, org
invites, wristband provisioning, low-balance warnings, wallet top-ups,
event reminders, ...) already goes through — calls `sendEmail()`
(`src/lib/email.ts`, via Resend) whenever `RESEND_API_KEY` is set, and
routes every buyer/attendee-facing SMS-shaped notification through
`sendWhatsApp()` (`src/lib/whatsapp.ts`, via Africa's Talking's WhatsApp
Business API, Tanzania-only) instead of `sendSMS()` directly — WhatsApp is
the primary channel attendees actually check in Tanzania. `sendWhatsApp()`
sends a real WhatsApp message when `AT_API_KEY`, `AT_WHATSAPP_USERNAME`,
and `AT_WHATSAPP_SHORTCODE` (the WhatsApp Business number registered to the
account — the SDK calls this `waNumber`) are all set; otherwise it falls
back to `sendSMS()` (`src/lib/sms.ts`), which itself sends real SMS via
Africa's Talking whenever both `AT_API_KEY` and `AT_USERNAME` are set.
`AT_SENDER_ID` (optional) is passed as the SMS "from" field when set —
`CHAAP` is the Sender ID registered with Africa's Talking for Tanzania;
leave it unset to send with no sender ID (the prior default behaviour).
Without any of those, the call still just lands in the `NotificationLog`
table, visible to admins at `/admin/notifications` — see the README's
"Simulated pieces" section — same dev-mode behavior as before, per channel.

**A note on Africa's Talking's WhatsApp sandbox**: as of this writing, its
sandbox endpoint is documented as "coming soon" — only the live/production
endpoint actually accepts WhatsApp sends. `AT_USERNAME=sandbox` (the
free-traffic sandbox this project's SMS already runs against) does **not**
currently support WhatsApp, so expect every WhatsApp send to fall back to
SMS (or to a console log, if SMS isn't configured either) until real
production WhatsApp credentials — a Meta-verified WhatsApp Business number
onboarded through Africa's Talking — are set.

SMS/WhatsApp need a phone number to send to, and no signup flow collects
one — `User.phone` is only ever populated opportunistically when a buyer
types a number at AIRPAY_ONLINE checkout (see `handleSellTickets`). An
attendee who never paid online (cash/offline order, or a walk-up wristband
provisioned by email) has no phone on file, so their WhatsApp/SMS sends are
silently skipped — they still get the email.

**Post-event memories**: `src/lib/post-event-memory-data.ts`'s
`runPostEventMemorySweep()` sends every checked-in attendee with a phone on
file a personalised WhatsApp recap (check-in time, cashless spend, marathon
finish time where available). Unlike event reminders below, this is
**organiser-triggered, not automatic** — a "Send post-event memories" button
on `/dashboard/events/[id]` (OWNER/STAFF only) fires it once the event has
ended, and it's idempotent per attendee via the same `NotificationLog`
pattern as every other notification here. Recommend organisers send it
1–2 hours after the event closes, once final check-ins and cashless spend
have settled.

## 5. Mobile money charging (optional)

Checkout currently uses `src/lib/payments/simulated.ts` — no real charge
happens, matching how a single-venue pilot actually starts (cash/manual
mobile money collected in person, marked paid instantly). The chosen
aggregator is **Airpay Tanzania**, which fronts M-Pesa, Tigo Pesa, and
Airtel Money behind one merchant integration ("Seamless mobile money").

`src/lib/payments/airpay.ts` and `airpay-crypto.ts` implement Airpay's
Collection API — OAuth token exchange, the AES-256-CBC/checksum envelope
their form-encoded calls require, the Seamless charge call, and
`verifyAirpayOrder()` for polling a charge's final status (their API has
no webhook — status has to be polled, there's no callback route to build).
This was built from a merchant-provided API reference, not Airpay's public
site (they don't publish this), so a few details are documented as
assumptions in `airpay-crypto.ts`'s comments (exact IV encoding in
`encdata`, the checksum's date format) — **test against Airpay's sandbox
and confirm these before any real charge runs through it.**

Set all seven `AIRPAY_*` env vars (see `.env.example`) to activate it —
`getActivePaymentProvider()` in `src/lib/payments/index.ts` only switches
over once every one of them is present. It is **not** wired into checkout
yet — see `airpay.ts`'s comments and the README for why (a real charge is
asynchronous; checkout needs a "waiting for you to confirm on your phone"
state and a network selector that don't exist yet), and treat that as a
follow-up task once credentials are verified against the sandbox.

**Poll-based verification, not webhooks.** Chaap uses poll-based Order
Verification, not webhooks — Airpay's documented API has no callback
mechanism (see `verifyAirpayOrder`'s own comment). `verifyAirpayOrder`
should be called after every payment initiation to resolve its eventual
PAID/FAILED outcome (`src/lib/pending-topups.ts`'s cron sweep is the one
caller wired up today — see §9). **If Airpay adds webhook support in
future, implement HMAC signature verification on that callback route
before enabling it** — don't trust an unauthenticated callback just because
it claims to be from Airpay. `AIRPAY_WEBHOOK_SECRET` in `.env.example` is
reserved for that day; it does nothing today.

**Bankcode availability, confirmed by Airpay support.** Only three of
Tanzania's mobile money networks are live on Airpay's side today —
`MPESA`, `AIRTEL`, and `TIGO` (Tigo Pesa / MIXX by Yas). **HaloPesa and
T-Pesa are not yet available** and will be enabled by Airpay later; until
then, `mapNetworkToBankcode()` in `airpay.ts` has no case for either, every
`mobileNetwork` zod schema that represents an actual Airpay charge
(`SELL_TICKETS`, `TOPUP_WALLET`, `SPLIT_PAYMENT`, `CHARGE_DIRECT_SALE` in
`sync-handlers.ts`) excludes them, and no buyer-facing checkout dropdown
offers them as an option. This is distinct from `WITHDRAW_WALLET`'s and
`ADD_MOBILE_MONEY_ACCOUNT`'s own `HALOTEL`/`HALOPESA` values, which
describe a payout *destination* an organiser pays out to manually — not an
Airpay charge — and are unaffected by this restriction.

## 6. Event reminders (Vercel Cron)

`src/lib/reminders.ts`'s `sendEventReminders()` finds every LIVE event
starting in roughly 24 hours and sends each ticket holder with a phone on
file a WhatsApp (falling back to SMS/log, same as every other notification)
reminder with their current wallet balance and the event's start time.
`src/app/api/cron/reminders/route.ts` exposes this as a `GET` endpoint that
only runs the job when the request's `Authorization: Bearer <token>` header
matches `CRON_SECRET` — set that env var (`openssl rand -base64 32`) for
this to do anything at all; without it, the route always returns 401.

`vercel.json` schedules Vercel Cron to hit that route hourly
(`0 * * * *`). An hourly cadence rather than one exact "24h before" run is
deliberate: `sendEventReminders()`'s own query window is a 2-hour band
(23h–25h out) specifically so a slightly-late or one-off-missed run still
catches every event, and the real "don't remind the same attendee twice"
guarantee is a `NotificationLog` lookup keyed on event + recipient inside
the function itself, not the schedule. (Vercel's Hobby plan limits cron
jobs to once a day — on Hobby, change the schedule to something like
`0 9 * * *` and accept that a very-last-minute event announced with under
~24h notice may not get a reminder in.)

## 7. Waitlist notifications (Vercel Cron)

Session 26 — when an organiser enables the waitlist on an event (per-event
toggle at `/dashboard/events/[id]/waitlist`), a sold-out ticket tier shows
"Join waitlist" instead of "Sold out" on the public event page. Joining is
free and requires no account (guest entries are supported).

Two things drive who gets notified:

- **Immediately**, when a ticket actually becomes available — an order
  cancellation/refund, a declined mobile-money payment releasing its
  reserved inventory, or an organiser raising a ticket type's quantity —
  `releaseWaitlistCapacity()` (`src/lib/waitlist.ts`) notifies the next
  person in that ticket type's queue by WhatsApp (falling back to SMS/log,
  same as every other notification), with a 2-hour link to buy.
- **Every 30 minutes**, `src/app/api/cron/waitlist/route.ts` calls
  `expireStaleWaitlistNotifications()`, which expires any notified entry
  whose 2-hour window closed without a purchase and immediately cascades
  the same notification to the next person in line — a spot never sits
  idle waiting for the next tick.

The cron route is gated by the same `CRON_SECRET` bearer token as the
reminders route above — no separate env var needed. `vercel.json` schedules
it at `*/30 * * * *`. (Vercel's Hobby plan limits cron jobs to once a day —
on Hobby, change the schedule to once daily and accept that a freed spot may
sit unclaimed for up to a day before the next person on the list is
notified; the immediate on-cancellation/on-capacity-increase notification
above still fires right away regardless of plan, since that path doesn't go
through this cron at all. Pro plan removes the once-daily limit.)

## 8. USSD for feature phones (Africa's Talking)

Session 31 — attendees on basic feature phones (no smartphone, no data) can
dial a USSD shortcode to check their wallet balance, top up, and see their
last transaction. `src/lib/ussd.ts` runs the menu; `src/app/api/ussd/route.ts`
is the endpoint Africa's Talking calls on every keypress. It uses the same
Africa's Talking account as SMS/WhatsApp (§4) but is inbound-only, so it
needs no `AT_API_KEY` — just its own secret.

**Before you go live**

1. Generate a secret: `openssl rand -base64 32`.
2. Set it as `AT_USSD_SECRET` in Vercel (Project Settings → Environment
   Variables) and redeploy. With no secret set, `/api/ussd` answers `401` to
   everything — that is the default, deliberately.
3. **Configure real Airpay first (§5).** Until the `AIRPAY_*` variables are
   all set, top-ups run on the simulator, which marks every charge paid
   instantly — so anyone with a wallet could dial in and credit it for free.
   Don't set `AT_USSD_SECRET` in production until Airpay is live.

**Register the shortcode in the Africa's Talking dashboard**

1. Sign in to the Africa's Talking dashboard and switch to the app whose
   `AT_USERNAME` you use for SMS (use the **Sandbox** app to test first).
2. Go to **USSD** → **Create channel**.
3. Set the **callback URL** to `https://chaap.africa/api/ussd`.
4. Configure the channel to send the header `X-AT-USSD-Secret` with the value
   of `AT_USSD_SECRET`. The endpoint checks this header and nothing else —
   see the note below if the dashboard has no field for it.
5. Save the channel and **note the shortcode Africa's Talking assigns**
   (e.g. `*384*xxx#`). That is the number attendees dial; put it on tickets,
   wristband hand-outs, and event signage. In the sandbox, test it from the
   dashboard's USSD simulator (or the simulator's phone number) before
   applying for a production shortcode, which Africa's Talking provisions
   per network.

**Verify the header can actually be set.** The endpoint authenticates
callers by the `X-AT-USSD-Secret` header, but this was built without access
to a live Africa's Talking account — confirm in the channel form that a
custom header is possible. If it only accepts a callback URL, the secret
can't reach us and every real request will be rejected; in that case either
front the route with a proxy that adds the header, or change
`verifyUssdSecret()` (`src/lib/ussd.ts`) to read the secret from the URL
instead — don't leave the endpoint open.

**What the menu does**

- Callers are identified by the phone number Africa's Talking reports,
  matched against `User.phone` — so only an attendee who typed their number
  at online checkout (§4) has a wallet USSD can find. Anyone else hears
  "No Chaap wallet found for this number".
- **Top up** starts an Airpay charge via the same handler as the in-app
  top-up. Airpay answers `PENDING` (the M-Pesa prompt goes to the caller's
  phone), and the wallet is only credited once that charge is confirmed —
  today that happens when the attendee next opens the app (the wallet page
  polls it). A feature-phone user who never opens the app is covered by the
  pending top-up sweep in §9, which credits them on its next run.
- Limits: TZS 2,000 minimum, TZS 500,000 maximum per top-up; TZS wallets
  only.

## 9. Pending top-up sweep (rides on the reminders cron)

Session 35 — **the problem.** A wallet top-up is a two-step thing: the
charge is started (row saved as `PENDING`), then the attendee approves the
mobile-money prompt on their phone. AirPay has no webhook, so the balance is
only credited when something polls `verifyAirpayOrder` for that order —
until now, only the app's own polling loop. A USSD user (§8) who dials the
shortcode, pays, and never opens the app has a paid-but-uncredited top-up:
they paid and their balance never moves.

**The sweep.** `runPendingTopupSweep()` (`src/lib/pending-topups.ts`) finds
every wallet `TOPUP` still `PENDING` that was created in the last 24 hours,
asks AirPay about each, and then:

- **paid** → credits the wallet, marks the row `COMPLETED` (with its
  `airpayRef`, so it shows up in AirPay reconciliation) and sends the
  attendee a WhatsApp/SMS: "Your top-up of TZS X has been confirmed — your
  new balance is TZS Y";
- **declined** → marks it `FAILED`, balance untouched;
- **still pending** (or AirPay unreachable) → left alone for the next run.

It is safe to run repeatedly and alongside the app: the credit is a
compare-and-swap on `status = PENDING`, so a top-up the app already
resolved is never credited twice, and a resolved row is never picked up
again. Top-ups older than 24 hours are assumed abandoned (the prompt
expired unanswered) and are not polled. It covers in-app top-ups too, not
only USSD ones.

**Where it runs.** Vercel's Hobby plan allows two cron jobs and both are
taken (`/api/cron/reminders` at `0 6 * * *`, `/api/cron/waitlist` at
`0 7 * * *`), so the sweep is **not** in `vercel.json`. Instead
`/api/cron/reminders` runs it after the reminder job, once a day at 06:00
UTC; the response includes a `pendingTopups` object with the counts. The
sweep runs even if the reminder job fails and never fails the reminders
run. `/api/cron/pending-topups` also exists as a standalone endpoint (same
`CRON_SECRET` bearer gate; returns `processed`, `confirmed`, `failed`,
`stillPending`, `alreadyResolved`) for triggering by hand:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://<your-domain>/api/cron/pending-topups
```

**Limits on Hobby.** With one run a day, a feature-phone user's balance can
be credited up to ~24 hours after they pay. A top-up made just after the
06:00 run that isn't resolved by the next one is at the edge of the 24-hour
window (Hobby crons may fire anywhere in their hour), so a late run can
skip it — check for stragglers with `/dashboard/events/<id>/airpay-reconciliation`
or by looking for old `PENDING` top-ups.

**Upgrading to Vercel Pro** lifts the once-a-day limit and the two-cron cap.
Then add `{ "path": "/api/cron/pending-topups", "schedule": "* * * * *" }`
(or every few minutes) to `vercel.json` and remove the sweep call from the
reminders route: top-ups would be credited within a minute or so of payment,
which is close to real time for a USSD user.

## 10. Season pass auto-renewal (rides on the reminders cron)

`src/lib/season-renewal.ts`'s `runSeasonRenewalSweep()` finds every
`autoRenewEnabled` season pass expiring within the next 30 days and sends
each still-`ACTIVE` holder with a phone on file a WhatsApp renewal offer
(a one-tap link to `/renew/[token]`, valid for 7 days), same as every other
notification here (falls back to SMS/log if WhatsApp isn't configured).
Idempotent via `NotificationLog`, same discipline as every other sweep in
this file.

**Where it runs.** Same two-cron-slot constraint as the pending top-up
sweep above — `/api/cron/reminders` runs the season renewal sweep after the
pending top-up sweep, once a day at 06:00 UTC; the response includes a
`seasonRenewal` object with `offersSent`/`skipped` counts. It runs
regardless of whether the reminder job or the top-up sweep succeeded, and a
season renewal failure never fails the reminders run either.

**Manual trigger.** An organiser can send offers immediately, without
waiting for the next cron run, via the "Send renewal offers now" button on
`/dashboard/season-passes` (per season pass) — same underlying
`sendRenewalOffer()` call, same idempotency guarantee.

**Upgrading to Vercel Pro** lifts the once-a-day limit, so renewal offers
(and every other sweep riding on this cron) could move to their own
more-frequent schedule instead of sharing the once-daily reminders slot.

## 11. Chaap Ads marketplace

A second, between-events revenue stream on top of the `/events` public
marketplace (`src/lib/chaap-ads.ts`) — two paid products, both charged to
the organiser via the same Airpay/simulator checkout every other paid
feature here uses:

- **Featured listing** — paid placement on `/events`. FEATURED (TZS 50,000
  / 7 days, up to 3 active platform-wide) and SPOTLIGHT (TZS 120,000 / 7
  days, at most 1 active platform-wide). Bought from `/dashboard/ads`
  ("Featured listings" tab); shown as an honestly-labelled "Featured"/
  "Sponsored" placement, never blended in with organic listings.
- **WhatsApp broadcast** — an organiser-authored message (160 characters)
  sent to previous Chaap attendees platform-wide, matched by event type
  (All / Marathon / Festival / Football). TZS 500 per estimated recipient,
  minimum TZS 25,000. Bought and sent from `/dashboard/ads` ("Broadcast"
  tab).

**No cron wiring.** Unlike the season-pass renewal sweep, nothing here
runs on a schedule. `expireListings()` runs inline whenever the
marketplace or the slot-availability check reads FeaturedListing rows —
no separate job needed. A broadcast scheduled for a future time sits as
SCHEDULED until an organiser presses "Send now" on it from the broadcast
history list; there's no job that fires it automatically at its
`scheduledAt` time.

**Admin visibility.** `/admin/analytics` has a "Chaap Ads" section: total
ad revenue this month, active featured listings, broadcasts sent this
month, and total broadcast recipients this month.

## 12. Ticket Pools (rides on the reminders cron)

`src/lib/ticket-pool.ts` — East African "chama"-style group crowdfunding
toward one ticket, started from an event's page ("Start a group pool") and
shared as a `/pools/<id>` link. Each contribution is its own mobile-money
charge straight into the pool's own running total (not routed through a
personal wallet), using the same Airpay/simulator checkout as every other
paid feature here. Reaching the target books a real order instantly;
missing the deadline (or the ticket type selling out just as the pool
filled) refunds every contributor.

**Two-part expiry, same split as wallet transfers (§ above doesn't cover
this, but the reasoning is identical to `wallet-transfer.ts`'s
`expireTransfers()`):**

- The cheap status flip (`OPEN` → `EXPIRED`, no money movement) happens
  inline, opportunistically, wherever a pool is read or written — no cron
  needed for that part.
- The actual refund — crediting each contributor's own event wallet with a
  `POOL_REFUND` transaction, auto-creating that wallet if they never
  registered one — has to run even if nobody ever opens that pool link
  again, so `runPoolRefundSweep()` rides `/api/cron/reminders` the same way
  the pending top-up sweep does (§9): both Hobby cron slots are already
  taken. `/api/cron/pool-refunds` also exists standalone for triggering by
  hand:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://<your-domain>/api/cron/pool-refunds
```

**Limits on Hobby.** Same as §9 — a pool that expires just after the 06:00
UTC run won't refund its contributors until the next day's run. A
refunded contributor can spend that credit at the event, or request it
back as real money through the existing wallet withdrawal flow
(organiser-approved payout) — there is no automated mobile-money
disbursement anywhere in this codebase (see the Wallet section above).

**Upgrading to Vercel Pro** — same remedy as §9: give `/api/cron/pool-refunds`
its own frequent schedule in `vercel.json` and drop the sweep call from the
reminders route.

## Rate Limiting

`src/lib/rate-limit.ts` is the one rate-limiting mechanism in this codebase
— a fixed-window counter backed by the `RateLimitHit` table in the same
Postgres database the app already uses. **No Redis/Upstash is used or
needed**: Vercel's serverless functions are stateless per-invocation, so an
in-memory counter would reset (or simply not be shared) across instances
and wouldn't actually enforce anything in production; the DB-backed
approach works correctly across instances with no extra infrastructure.
There's nothing to configure — it just works once `DATABASE_URL` is set.

Limits currently enforced, all keyed so one abusive source can't exhaust
another's quota:

| Endpoint | Limit | Keyed by |
|---|---|---|
| Login (`src/auth.ts`) | 5 attempts / 15 min | email **and** IP (either tripping blocks the attempt; a successful login clears both) |
| `/api/register` | 5 / 10 min | IP |
| `/api/password-reset/request` | 5 / 10 min | IP |
| `/api/vendor/magic-link/request` | 5 / 10 min, **and** 3 / hour | IP, and separately the target email |
| `/api/sponsor/magic-link/request` | 5 / 10 min, **and** 3 / hour | IP, and separately the target email |
| `/api/ussd` | 10 / min | phone number |
| `/api/cron/*` | 10 / hour | IP — a second layer behind the `CRON_SECRET` bearer check, checked only *after* the secret matches so an anonymous flood never costs a DB round trip |

The login and magic-link endpoints use two independent buckets on purpose:
an IP-keyed bucket stops one source hammering many targets (credential
stuffing, enumerating vendor/sponsor emails), while the
email-keyed/phone-keyed bucket stops one target being hammered from many
rotating IPs. Either bucket tripping blocks the request.

On the login form specifically, a rate-limited attempt is surfaced to the
user as "Too many login attempts. Please try again in 15 minutes." (via a
custom `CredentialsSignin` error `code`) — distinct from the generic
"Invalid email or password." shown for an actually-wrong password, so a
legitimate user isn't left guessing why a correct password suddenly stops
working.

## Next.js version

Upgraded from 14.2.35 to **15.5.28** (not the 16.x `latest` tag) — Vercel
backports security fixes to the 15.x line under a `backport` dist-tag, and
15.5.28 already patches every CVE `npm audit` flagged, including three
criticals (Windows RCE, AVIF RCE, SVG RCE), without the added breaking-change
surface of a second major version jump. Check `npm view next dist-tags
--json` for the current `backport` version before upgrading again.

Migration notes for next time this needs revisiting:

- `params`/`searchParams` (and `cookies()`/`headers()`) are now
  Promise-based in Route Handlers and page/layout components — use
  `npx @next/codemod@latest next-async-request-api .` rather than migrating
  by hand; it covers nearly everything, but re-run `tsc --noEmit` afterward
  and check test files that call route handlers directly (the codemod
  doesn't update their call sites).
- The original `next-pwa` package is unmaintained; this project runs
  **`@ducanh2912/next-pwa`**, a maintained drop-in fork — see
  `next.config.mjs`'s `withPWAInit` block. Its config shape differs from the
  original: `skipWaiting` and `runtimeCaching` live under a nested
  `workboxOptions` object, while `dest`/`register`/`disable`/
  `cacheOnFrontEndNav` stay top-level. Confirm this against the installed
  package's own `.d.ts` before changing it — the docs are ambiguous on this
  point.
- `next build`'s lint step enforces `@next/next/no-html-link-for-pages` —
  any literal `<a href="/some-real-page">` fails the build; use `next/link`.

## Post-deploy checklist

- [ ] Log in as the seeded admin (`admin@chaap.dev` if you ran
      the seed script) and change that password immediately, or delete
      the seed accounts and create a real admin via the database directly.
- [ ] Confirm `/admin/notifications` is reachable — it's how you'll relay
      password resets and other notifications until a real email/SMS
      provider is wired up.
- [ ] Do one real offline test: load the app once online, then disable
      networking on the device and confirm browsing/buying/scanning still
      work (this is the entire point of the architecture — worth
      confirming on the actual deployed build, not just locally).

<!-- trigger --> 
<!-- webhook registered -->
<!-- sessions 24-31 deploy trigger -->

<!-- -->
