# Phase R1 — bookings in the database, notifications, admin

Branch `phase-r1-bookings-outbox-admin`. Commits: `ea66a1d` (R1-FIX, shipped first
because chat was down), then the R1 work in this report.

Every number below is from a command run in this workspace; nothing is inferred.

## 1. Bookings left `data/bookings.json` for a real table

`src/db/schema.ts` + migration `drizzle/0002_lean_ikaris.sql`:

```
bookings
  id uuid pk · reference text UNIQUE · conversation_id → conversations(id)
  service · language · language_on_request · date · time · duration_minutes
  contact_encrypted · contact_hash · contact_masked
  name · setting · specialty · notes · timezone · urgent
  status booking_status {submitted|assigned|cancelled}
  idempotency_key UNIQUE · created_at · updated_at · cancelled_at
```

Three guards, all at database level, so a double “yes” cannot create two rows:

| guard | what it stops |
|---|---|
| `bookings_idempotency_uq` | the same confirmation applied twice |
| `bookings_live_slot_uq` (partial, `status <> 'cancelled'`) | two live bookings on one slot |
| `bookings_reference_uq` | duplicate public references |

Import (real output):

```
$ npm run bookings:import
Import data/bookings.json: 3 record(s), mode=DRY RUN
  would import BK-MXBF4F1Z-1  2026-12-07 15:00  submitted  contact=u•••@example.com
  ...
$ npm run bookings:import -- --apply
Summary: 3 imported, 0 skipped, 0 failed
$ npm run bookings:import -- --apply       # re-run is safe
Summary: 0 imported, 3 skipped, 0 failed
$ ls data/bookings.json
ls: cannot access 'data/bookings.json': No such file or directory
```

`data/bookings.json` no longer exists; a copy is in `.backups/` (gitignored).
`jsonBookingStore()` is gone; `DbBookingStore` implements the same `BookingStore`
interface, so no dialog code changed.

## 2. Contact encryption (AES-256-GCM)

`src/server/crypto/contact.ts`: `v1:<iv>:<tag>:<ciphertext>`, key from
`BOOKING_ENCRYPTION_KEY`, lookup hash from `BOOKING_HASH_KEY`, mask for every list
and log. Rotation: `BOOKING_ENCRYPTION_KEY_PREVIOUS` (decrypt window) +
`npm run bookings:rotate-key` — documented in README.

Real row after import:

```
 reference    | contact_masked  | enc_prefix           | enc_len
 BK-MXBF4F1Z-1| u•••@example.com | v1:TDIxwtmYNGFtYak   |      69
```

`handoffs.contact` (a plain text column in Phase 3) was renamed to
`contact_encrypted` in `drizzle/0003_encrypt_handoff_contact.sql`; tickets now
store the same ciphertext + hash + mask triple.

## 3. Transactional outbox + worker

`outbox(kind, payload, status, attempts, next_attempt_at, last_error, sent_at, channel)`.
The row is inserted **in the same transaction** as the booking or handoff.

Live delivery test to local doubles (`scripts/dev/webhook-catcher.mjs`,
`scripts/dev/smtp-catcher.mjs` — development only):

```
$ npm run outbox:send
{"channel":"webhook+email","result":{"claimed":15,"sent":15,"failed":0},
 "depth":{"pending":0,"failed":0,"sent":15}}

webhook received:
{"event":"booking.created","signature":"sha256=56281f004ffed…",
 "payload":{"date":"2026-12-20","time":"18:00","contact":"f•••@example.com",
            "service":"phone","language":"Bengali","reference":"BK-MXC8001Y-1"}}

$ (SMTP only, no webhook) npm run outbox:send
{"channel":"email","result":{"claimed":1,"sent":1,"failed":0}}
smtp received: from assistant@voxrelay.local → team@voxrelay.local
              subject "[VoxRelay] New booking request"
              body: contact: f•••@example.com …
```

Payloads carry the **masked** contact, never the plaintext or the ciphertext.

`/api/health` with a channel configured:

```json
"notifications": {"channel":"webhook+email","status":"configured",
  "transports":["webhook","email"],
  "queue":{"pending":0,"failed":0,"sent":16,"oldestPendingAgeSeconds":null}}
```

and with none configured (the default in `.env`): `"channel":"none"`,
`"status":"NOT CONFIGURED"`, `"missingEnv":["NOTIFY_WEBHOOK_URL","SMTP_HOST",…]`,
queue depth still reported; chat is unaffected (proved in `tests/r1-http.test.ts`
case 5).

Retry policy: 30 s → 60 s → 120 s … capped at 1 h, `OUTBOX_MAX_ATTEMPTS` (5)
then `failed` with `last_error` kept. Tested deterministically in
`tests/r1-outbox.test.ts` (9 tests: backoff, pending + future `next_attempt_at`,
skip-before-due, success, give-up, no-channel no-op, queue depth).

## 4. When a ticket may exist

`handoffAfter = 3` consecutive unclear messages, a human request (via the
Talk-to-a-human control, which posts `/api/handoff`), or an emergency phrase
(new: `src/server/assistant/dialog/emergency.ts`, 9 patterns).

| scenario | tickets | evidence |
|---|---|---|
| 10 gibberish messages | 0 (≤ 1 allowed) | `tests/r1-handoff.test.ts` — one nudge, no apology loop |
| 3 consecutive unclear | 1 | same file |
| emergency phrase | 1 (+ “call 999”, no diagnosis) | same file |
| second emergency / 4th unclear | still 1 | same file |

Behaviour change worth naming: “my father has chest pain and cannot breathe”
used to be classified as a *complaint* (“You’re right to call that out”); it is
now an emergency with the 999 line and a ticket.

## 5. Admin: real login, real pages

`admin_users` (scrypt), `admin_sessions` (sha256 of the cookie token, 8 h
expiry), `audit_log`, `login rate limit` (5 failures / 15 min / ip+email).

```
$ npm run admin:create -- --email=ops@voxrelay.local --password='correct horse battery staple'
Created admin ops@voxrelay.local (role admin).

$ (live, Playwright) /admin
401 /api/admin/me   → login form
200 /api/admin/login
200 /api/admin/me   → heading "VoxRelay Admin"
200 /api/admin/queue → Bookings tab: 5 rows · Audit log: 12 rows
screenshots: evals/reports/shots/r1-admin-{tickets,bookings}.png

$ curl -i /api/admin/queue?type=tickets        (dev server, production mode)
no cookie    → 401 {"error":{"code":"unauthorized"}}
wrong cookie → 401 {"error":{"code":"unauthorized"}}
$ curl -i …                                   (production build)
no cookie / wrong cookie → 404 (the admin surface is not discoverable)
```

Actions: mark ticket/unknown closed, export tickets/bookings/feedback/unknown as
JSONL; every one writes `audit_log(actor_type, actor_id, action, target, detail)`.
Verified: `ticket.closed` row with `actorId` = the logged-in admin and
`detail.actorEmail` = their address.

## 6. Retention and “delete my data”

One job, every table (`scripts/purge-old.ts`), dry run by default:

```
$ npm run db:purge                  # with one 120-day-old row set inserted
  conversations 1 · messages 1 · feedback 0 · handoffs 1
  unknown_queue 1 · bookings 1 · outbox (sent/failed) 1 · audit_log 1
$ npm run db:purge -- --apply
Deleted. Children cascade from conversations.
$ psql … conversations=0 bookings=0 audit_demo=0 live_bookings=5
```

`/delete-my-data` (page + `POST /api/privacy/delete-my-data`) deletes a booking
and its conversation when the caller gives reference **and** contact:

```
wrong contact            → 404 {"error":{"code":"not_found"}}
correct pair             → 200 {"ok":true,"deleted":{"bookings":1,"conversations":0}}
same pair again          → 404        (nothing to leak)
audit_log: system / privacy.delete_my_data / BK-MXC81MZ1-1 / self_service=true
bookings row after      → 0
```

## 7. Tests

| file | tests | what |
|---|---|---|
| `tests/r1-crypto.test.ts` | 6 | round trip, fresh IV, tampered ciphertext, hash/normalise, rotation window, production without key |
| `tests/r1-bookings-db.test.ts` | 8 | ciphertext+maks columns, idempotency, 3 parallel creates → 1 row, slot guard, rebook after cancel, lookup needs contact, ticket encryption, outbox in-transaction |
| `tests/r1-outbox.test.ts` | 9 | backoff, retry, not-before-due, success, give-up, no-channel no-op, depth |
| `tests/r1-purge.test.ts` | 2 | dry run counts every table and deletes nothing; apply deletes only old rows |
| `tests/r1-admin-auth.test.ts` | 12 | scrypt verify/salt, rate limit, 401 without/with wrong cookie, identical 401 for unknown user, login → cookie → queue, expired session, audit row, production 404 |
| `tests/r1-handoff.test.ts` | 6 | ticket rules incl. 10-gibberish bound and emergencies |
| `tests/r1-http.test.ts` | 8 | real `next start` + fetch: `hi`, browser Origin, proxy Origin, foreign Origin 403, no channel, fresh session, stale conversation, health self-test |

Final state of the repository:

```
$ npx tsc --noEmit      → 0 errors
$ npx vitest run        → 30 files, 505 tests passed
$ npm run eval          → PASS 100.0 % of 260 turns, 0 must-never
$ npm run build         → clean
$ npm run check:startup → OK (required settings present)
$ npm audit --omit=dev  → 0 vulnerabilities
```

## Gaps / not done (stated, not hidden)
- `bookings.contact` decryption happens on read for the dialog's own use; there is
  no admin UI that shows it, and the admin API has no route to it at all.
- Rate limiting for admin login is in-process (one instance). Multiple instances
  would need a shared store — noted in `src/server/admin/auth.ts`.
- The outbox worker is a CLI (`npm run outbox:watch`); it is not a supervised
  process manager job. Deployment must run it (systemd/cron).
- `leadTimeHours()` gate is still silently off (R0 finding, unchanged).
- Notification payloads are masked; if the team needs the real contact to call
  back, that is a product decision that needs its own access-controlled view.
