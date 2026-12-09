# Secrets and configuration

Every environment variable the app reads, what it is for, whether production
refuses to start without it, how to generate the value, and where to keep a copy.

The gate that enforces the "required" column is
`scripts/assert-startup.ts` → `src/server/startup.ts`. It runs from
`npm run prestart` (production), `npm run dev` (development) and
`npm run check:startup[:prod]`. It prints the variable name and the fix, then
exits 1 without binding a port.

```
$ npm run check:startup:prod
Mode: production (strict)
VoxRelay cannot start — 1 required setting is missing or invalid:
  - ADMIN_PASSWORD_HASH: no admin account exists ... npm run admin:create
```

## Where the file lives

| environment | file | committed? |
|---|---|---|
| local | `.env` | **no** — in `.gitignore` |
| CI | GitHub Actions secrets, injected as env | no |
| staging / production | the platform's secret store (Docker/Kubernetes secret, Fly secrets, Vercel env) | no |

`.env.example` is the committed template; it contains only non-secret,
development-grade values. Copy it, then replace every key.

```bash
cp .env.example .env
chmod 600 .env
```

## Environment variables

Legend: **prod** = fatal in production, warn in development. **req** = fatal
everywhere. **opt** = never fatal.

| variable | prod | what it does | how to produce it |
|---|---|---|---|
| `DATABASE_URL` | req | Postgres connection string used by chat, bookings, admin, outbox, audit | your database provider |
| `SESSION_SECRET` | req | HMAC key that signs the `voxrelay_session` cookie. ≥32 chars in production | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `APP_ORIGINS` | prod | Comma-separated browser origins allowed to POST. **Production trusts only this list** — loopback and `*.e2b.app` are development-only | your public origin(s), e.g. `https://clinic.voxrelay.app` (https only in production). **Do not use `example.com`** — it is reserved, can never be a real origin, and since R13 the startup gate treats it as fatal in production |
| `BOOKING_ENCRYPTION_KEY` | prod | AES-256-GCM key for booking/handoff contacts at rest | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `BOOKING_HASH_KEY` | prod | HMAC key for the contact lookup hash. **Permanent** — changing it breaks lookup of every stored contact | same command, a different value |
| `BOOKING_ENCRYPTION_KEY_PREVIOUS` | opt | Decrypt-only fallback during a key rotation | the old `BOOKING_ENCRYPTION_KEY` |
| `NOTIFY_WEBHOOK_URL` | prod¹ | Webhook that receives `booking.created`, `booking.cancelled`, `handoff.created` | your endpoint; a channel must exist in production |
| `NOTIFY_WEBHOOK_SECRET` | opt | Adds `x-voxrelay-signature: sha256=<hmac>` so the receiver can verify the call | `openssl rand -hex 32` |
| `SMTP_HOST` `SMTP_PORT` `SMTP_SECURE` `SMTP_USER` `SMTP_PASS` | prod¹ | SMTP relay for the same notifications. `SMTP_SECURE=1` for implicit TLS (465), `0` + STARTTLS for 587 | your mail provider |
| `NOTIFY_EMAIL_FROM` `NOTIFY_EMAIL_TO` | prod¹ | Envelope addresses for notifications | your mail provider + the team inbox |
| `OUTBOX_MAX_ATTEMPTS` | opt | Attempts before an outbox row is marked `failed` (default 5) | number |
| `OUTBOX_INTERVAL_MS` | opt | Delay between drain passes for `npm run outbox:watch` (default 15000) | milliseconds |
| `ADMIN_TOKEN` | opt | Development-only shared token for `Authorization: Bearer`. Production ignores it | `openssl rand -hex 24` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD_HASH` | prod² | The admin account itself: created once as a row in `admin_users` with `npm run admin:create` (scrypt hash, never the password). The startup gate checks the table | `npm run admin:create -- --email=… --password='…'` |
| `RETENTION_DAYS` | opt | Visitor data retention for the purge job (default 90) | number |
| `AUDIT_RETENTION_DAYS` | opt | Audit-log retention (default 365) | number |
| `LLM_PROVIDER` `LLM_API_KEY` `LLM_MODEL` `LLM_BASE_URL` `LLM_FALLBACK_MODEL` | opt | Only for the opt-in real-model adapter. The default `rules` provider makes **no network calls and needs no key** | provider dashboard |
| `EMBEDDING_PROVIDER` `EMBEDDING_MODEL` `EMBEDDING_DIM` | opt | Retrieval embeddings; `mock` by default | — |
| `APP_ORIGIN` | opt | Singular alias of `APP_ORIGINS`, kept for older deployments | — |
| `TRUST_PROXY` | opt | Set to `1` when a proxy terminates TLS in front of the app | `1` |

¹ A notification channel is required in production: **either** `NOTIFY_WEBHOOK_URL`
**or** `SMTP_HOST` + `NOTIFY_EMAIL_FROM` + `NOTIFY_EMAIL_TO`. Without one, a
booking is stored and queued but nobody is told.

² The gate reports the variable name `ADMIN_PASSWORD_HASH` because the hash is
what matters; the value lives in the database (`admin_users.password_hash`,
`scrypt$16384$8$1$…`), not in the environment.

## Development defaults

`npm run dev` starts with only `DATABASE_URL`. Everything else warns:

* no keys → an in-process development key encrypts contacts (fine for a laptop,
  fatal in production, and rows written with it cannot be read without it)
* no `APP_ORIGINS` → loopback and `*.e2b.app` origins are trusted
* no channel → calls are queued and `/api/health` says `NOT CONFIGURED`

## Rotating the contact keys

`BOOKING_ENCRYPTION_KEY` rotates; `BOOKING_HASH_KEY` does not (a lookup is a hash
comparison, so a new hash key simply stops matching).

1. Set `BOOKING_ENCRYPTION_KEY=<new>` and `BOOKING_ENCRYPTION_KEY_PREVIOUS=<old>`,
   restart. Reads now try the new key, then the previous one.
2. `npm run bookings:rotate-key` (dry run: how many rows still need it), then
   `npm run bookings:rotate-key -- --apply`.
3. Remove `BOOKING_ENCRYPTION_KEY_PREVIOUS` and restart.

Ciphertexts are versioned (`v1:<iv>:<tag>:<ciphertext>`), so a future algorithm
change adds `v2:` and can read both.

## Where to back the keys up

Losing a key is losing the data — the columns hold ciphertext, and nothing
recoverable is stored next to it.

| secret | keep a copy in | why |
|---|---|---|
| `BOOKING_ENCRYPTION_KEY` | the password manager **and** the infrastructure secret store; one offline copy in a sealed envelope or hardware key for the owner | without it, every stored contact is unreadable |
| `BOOKING_HASH_KEY` | same places | permanent; without it no booking can be found by contact |
| `SESSION_SECRET` | secret store only | losing it logs everyone out — annoying, not destructive |
| `NOTIFY_WEBHOOK_SECRET` | secret store, plus the receiver's config | both sides must agree |
| `SMTP_PASS`, `DATABASE_URL` (with password) | secret store; rotate at the provider | credentials, not keys |
| admin passwords | nowhere — only the scrypt hash is stored | a lost password is a reset (`admin:create`), not a recovery |

Rules of thumb:

* never put a key in git, a chat message, an issue, a screenshot or a log line;
  the app masks contacts (`f•••@example.com`) and never logs a key
* rotate the database password and SMTP password if a laptop is lost; rotate
  `BOOKING_ENCRYPTION_KEY` only with the three steps above
* record **which** key version encrypts what: today the `v1:` prefix plus
  `BOOKING_ENCRYPTION_KEY_PREVIOUS` covers a single rotation. Keep the previous
  key until `npm run bookings:rotate-key` reports 0 rows to re-encrypt
* back up the database and the keys separately — a backup restored without the
  key is ciphertext

## Checking a configuration

```bash
npm run check:startup          # development rules: warnings only
npm run check:startup:prod     # production rules: exit 1 and the reason
npm run check:health           # live config (this app) + queue depth, if the app is running
```

`/api/health` repeats the same information at runtime and never prints a secret:
channel name, queue depth, whether encryption round-trips, whether sessions sign.
