# R1-HARDEN — production stops trusting convenience

Branch `phase-r1-bookings-outbox-admin` (continues R1). No new features: five
fixes to things that were only safe because the only deployment so far was a
sandbox.

Everything below is real output from this workspace.

## 1. Origin policy: production trusts APP_ORIGINS only

`src/server/http/origin.ts`. Before HARDEN, loopback and `*.e2b.app` were
allowed in every mode — the R1-FIX shortcut that got the preview working. Any
production deployment would therefore have accepted a browser on
`http://localhost:3000` or on somebody else's `*.e2b.app` sandbox.

| | development | production |
|---|---|---|
| `APP_ORIGINS` entry | allowed | allowed |
| Origin host == Host | allowed | **rejected** |
| Origin host == X-Forwarded-Host | allowed | **rejected** |
| `localhost` / `127.0.0.1` / `[::1]` | allowed | **rejected** |
| `*.e2b.app` | allowed | **rejected** (unless listed) |
| no Origin header (curl, server-to-server) | allowed | allowed |

Live, on the production server (`npm start`, NODE_ENV=production):

```
allowlisted preview origin  → HTTP 200  "text":"Hey! "
loopback origin             → HTTP 403  {"error":{"code":"cross_origin","message":"Request blocked",
                                "retryable":false,"reason":"origin-not-in-app-origins"}}
```

The 403 body now names the rule that failed; `cross_origin` alone was useless
during R1-FIX. Same line in the server log:

```json
{"event":"request.blocked","code":"cross_origin","origin":"http://127.0.0.1:3000",
 "reason":"origin-not-in-app-origins","expected":["https://3000-i1xd5o9imwn71g3k11rz8.e2b.app"]}
```

Tests (`tests/r1-harden.test.ts`, 8 origin cases) and over HTTP
(`tests/r1-http.test.ts` cases 2, 2b, 2c, 3, 4):

```
✓ production: an origin listed in APP_ORIGINS is allowed
✓ production: a foreign origin is rejected even when it matches Host
✓ production: a loopback origin is rejected (accepted in development)
✓ production: a *.e2b.app preview origin is rejected (accepted in development)
✓ production: the same preview origin is allowed once it is in APP_ORIGINS
✓ development: a same-host origin is still allowed, a foreign one is not
✓ both modes: no Origin header is allowed
```

## 2. Cookies and CSP: always secure in production

`secureTransport({ https })` = `https || NODE_ENV === "production"`. The CSRF
cookie and the `upgrade-insecure-requests` directive use it, so a production
request that arrives over plain http (TLS terminated at the proxy) still gets a
`Secure` cookie. In development both follow the scheme the browser actually used
— a `Secure` cookie on an http preview is dropped and every double-submit fails.

Live, production server:

```
set-cookie: voxrelay_csrf=4db59b…; Path=/; Max-Age=2592000; Secure; SameSite=lax
strict-transport-security: max-age=31536000; includeSubDomains
content-security-policy: … base-uri 'self'; object-src 'none'; upgrade-insecure-requests
```

Live, `next dev` on http:3001:

```
set-cookie: voxrelay_csrf=cb3f4f…; Path=/; Max-Age=2592000; SameSite=lax   (no Secure)
strict-transport-security: (absent)
upgrade-insecure-requests count: 0
```

Tests:

```
✓ secureTransport: production is secure regardless of the request scheme
✓ production: an http request still gets Secure cookie, upgrade-insecure-requests and HSTS
✓ development: an http request gets neither Secure nor upgrade-insecure-requests
✓ development over https: the cookie is Secure again (real scheme wins)
✓ 9. production responses carry a Secure CSRF cookie and upgrade-insecure-requests   (over real HTTP)
```

## 3. Startup gate: production fails, development warns

`src/server/startup.ts`. Fatal in production, warning in development:

| setting | production | development |
|---|---|---|
| `DATABASE_URL` | fatal | fatal |
| `SESSION_SECRET` | fatal, ≥32 chars | fatal if absent |
| `APP_ORIGINS` | fatal, must be absolute and https | warns |
| `BOOKING_ENCRYPTION_KEY` + `BOOKING_HASH_KEY` | fatal if absent **or the dev fallback** | warns |
| notification channel | fatal if neither webhook nor SMTP | warns |
| an admin account with a password hash | fatal (checked in `admin_users`) | not checked |

`npm start` runs it from prestart, before a port is bound:

```
> tsx scripts/assert-startup.ts --production
Mode: production (strict)
{"event":"config.admin_ready","admins":1}
Startup configuration OK (required settings present).
```

Failures, really run:

```
$ npm run check:startup:prod            # .env with no APP_ORIGINS, no channel
VoxRelay cannot start — 2 required setting(s) are missing or invalid:
  - APP_ORIGINS: APP_ORIGINS is not set, so no browser origin may call the API in production. …
  - NOTIFY_WEBHOOK_URL: No notification channel (NOTIFY_WEBHOOK_URL or SMTP_* + NOTIFY_EMAIL_*). …

$ npm run check:startup:prod            # with a stale admin table / no admin row
VoxRelay cannot start — 1 required setting is missing or invalid:
  - ADMIN_PASSWORD_HASH: no admin account exists, so nobody can log in at /admin.
    Create one with: npm run admin:create -- --email=you@example.com --password='…'

$ npm run check:startup                 # development
Mode: development (warnings only)
WARN  APP_ORIGINS: … development allows loopback and *.e2b.app origins automatically …
Startup configuration OK (required settings present).
```

Two bugs the new tests caught while writing them, both fixed rather than
asserted around:

1. the dev-key branch pushed its warning into `problems`, so development failed
   the gate it was supposed to pass;
2. `scripts/assert-startup.ts` read `count(*)` through the wrong result shape and
   reported "no admin account" while `ops@voxrelay.local` was in the table.

Tests: 9 cases in `tests/r1-harden.test.ts` (complete config, missing
APP_ORIGINS, http origin in production, missing keys vs dev warning, missing
channel vs dev warning, no admin account, unreadable `admin_users`, development
never blocks on admin).

## 4. `docs/agent-upgrade/secrets.md`

Every variable with: required-where, what it does, how to generate it, and where
to back it up — including which secrets are recoverable (`SESSION_SECRET`: people
are logged out) and which are not (`BOOKING_ENCRYPTION_KEY`: the data is gone),
plus the two-key rotation procedure and the "back up the database and the keys
separately" rule. `npm run check:health` was added so the doc's last line is a
command that exists; it reads `/api/health` and exits non-zero when the status is
not `ok`.

## 5. `.env.example` keeps the live-proof settings

The webhook and SMTP entries used in the R1 delivery proof are now real entries,
not comments, with a note that the loopback values are the local test doubles:

```
NOTIFY_WEBHOOK_URL=http://127.0.0.1:4111/hook
NOTIFY_WEBHOOK_SECRET=dev-secret
SMTP_HOST=127.0.0.1
SMTP_PORT=2525
SMTP_SECURE=0
NOTIFY_EMAIL_FROM=assistant@voxrelay.local
NOTIFY_EMAIL_TO=team@voxrelay.local
```

`APP_ORIGINS=https://app.example.com` is listed too (commented guidance removed:
production requires it). This sandbox's `.env` carries the real preview origin
and the same channel, so a restart keeps both working.

## Full suite after the changes

```
$ npx tsc --noEmit      → 0 errors
$ npx vitest run        → 31 files, 527 tests passed
$ npm run eval          → 100.0 % of 260 turns · 64 cases · 0 must-never
$ npm run build         → clean
$ npm run check:health  → status: ok (7/7 checks, notifications webhook+email, pending 2, failed 0, sent 21)
$ npm audit --omit=dev  → 0 vulnerabilities
```

## Notes / consequences, stated plainly

- Production now needs `APP_ORIGINS`, or it will not start. That is intentional,
  but it means the preview URL and the deploy URL must both be maintained in that
  variable whenever the host changes.
- Requiring a notification channel in production is a product decision I made
  because a booking nobody is told about is a lost customer. A deployment that
  genuinely wants silent mode cannot start as-is.
- `next dev` in this workspace rewrites `.next/`, which then breaks
  `tests/r1-http.test.ts` ("no production build found"). Rebuild before running
  the HTTP suite; running dev and the HTTP suite against the same directory is
  not supported.
- Two tests used to depend on the developer's `.env` having no mail channel
  (`r0-security` health text, `r1-outbox` no-channel path). They now force the
  no-channel state instead of inheriting it — the behaviour under test is
  unchanged.
