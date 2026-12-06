# R1-FIX — every chat message returned “Reply failed.”

**Status: fixed, verified over real HTTP and in a browser behind a proxy.**
Commit `ea66a1d` on `phase-r1-bookings-outbox-admin`.

## Root cause (one sentence)

The R0 origin check required the browser’s `Origin` header to equal `${scheme}://${Host}`,
but the preview proxy rewrites `Host`/`X-Forwarded-Host` to the upstream socket
(`127.0.0.1:3000`), so **every** same-origin `POST /api/chat` was judged cross-origin,
rejected with `403 cross_origin`, and the UI rendered that as “Reply failed.”

## Evidence

Server log line captured from the middleware diagnostic (`src/middleware.ts`,
`reject()`), triggered by a real browser request to the preview:

```json
{"ts":"2026-12-06T19:01:41.461Z","event":"request.blocked","code":"cross_origin",
 "path":"/api/chat","method":"POST",
 "host":"127.0.0.1:3000","forwardedHost":"127.0.0.1:3000","forwardedProto":"http",
 "origin":"https://4000-i1xd5o9imwn71g3k11rz8.e2b.app","secFetchSite":"same-origin",
 "hasCsrfCookie":false,"hasCsrfHeader":false,
 "expected":["http://127.0.0.1:3000"]}
```

Browser reproduction (Playwright, page served through a proxy that rewrites `Host`):

| | before | after |
|---|---|---|
| HTTP status of `POST /api/chat` | `403` `{"error":{"code":"cross_origin"}}` | `200` (SSE) |
| UI text | `hi` → **“Reply failed.” Retry** | `hi` → **“Hey! What can I help you with?”** |
| screenshot | — | `evals/reports/shots/r1-fix-chat-through-proxy.png` |

The exact request the preview browser makes, replayed with curl:

```text
$ curl -sS -X POST http://127.0.0.1:3000/api/chat \
    -H 'origin: https://3000-i1xd5o9imwn71g3k11rz8.e2b.app' \
    -H 'sec-fetch-site: same-origin' -H 'cookie: voxrelay_csrf=…' -H 'x-csrf-token: …' \
    --data '{"message":"hi"}'
event: meta
data: {"type":"meta","conversationId":"b531aee8-…","mode":"general","language":"en"}
event: token
data: {"type":"token","text":"Hey! "}
HTTP 200
```

Checks that were **not** the cause (verified, not assumed):

| suspicion | result |
|---|---|
| missing migrations | `migrations: pass — 4/4 applied` |
| missing tables | `schema: pass — 10 tables present` |
| encryption key absent | `encryption: pass — AES-256-GCM round trip ok` |
| notification channel absent | `notifications: warn — NOT CONFIGURED` (chat still 200) |
| rate limiter / client IP | not reached; the request never left the middleware |
| CSP blocking SSE | `connect-src 'self'`, stream is same-origin — replies stream fine |
| exception in outbox/booking code | none on this path (no booking in a “hi” turn) |
| session cookie / ownership | `hasCsrfCookie/header` irrelevant — both present in other runs; ownership fallback added anyway |

## The fix (smallest change that removes the cause)

1. **`src/server/http/origin.ts` (new)** — proxy-aware origin policy. Allowed when any holds:
   `Host`, `X-Forwarded-Host`, `APP_ORIGINS` (comma-separated), loopback hostname, or a
   `*.e2b.app` preview hostname. `Sec-Fetch-Site: cross-site` is still a hard reject, and a
   foreign origin (`https://evil.example`) still gets `403 cross_origin`.
2. **`src/middleware.ts`** — uses that policy; the CSRF cookie is `Secure` only when the
   *browser* is on https (a `Secure` cookie on an http origin is silently dropped, which
   would fail the double-submit instead); a rejected request still returns a usable cookie;
   every rejection is logged with host/origin/forwarded values.
3. **Startup gate** — `scripts/assert-startup.ts` runs on `npm start` / `npm run dev`:
   required settings (`DATABASE_URL`, `SESSION_SECRET`, and in production the two booking
   keys) stop the process with a message naming the variable; optional ones
   (webhook/SMTP) only warn. No more “works until the first message”.
4. **`/api/health` runs a real self-test** — database, migrations, schema, encryption round
   trip, session signing, one dummy dialog turn, notification channel. `ok` only if every
   required check passes; otherwise `degraded` (+`reasons`), or `down`/503 without a DB.
5. **Honest failures in chat** — `POST /api/chat` with a stale or foreign `conversationId`
   now continues in a new conversation instead of 404; a tool write failure is logged and a
   failed booking says “please treat it as NOT booked yet”.
6. **User-facing errors** (`src/components/chat.tsx`) — “Reply failed.” replaced by cause:
   rate limited → “Wait about a minute…”; expired session → “Start a new chat”; server
   problem → “Retry in a moment — or use Talk to a human.” Each attempt sends a fresh
   `x-request-id`; a `csrf_token_invalid` gets exactly one silent retry with the refreshed
   cookie.
7. **CI** — migrate → startup gate → `npm test` → `npm run build` → HTTP regression tests.

## Test output (real)

```text
$ npx vitest run tests/r1-http.test.ts        # spawns `next start`, real fetch
 ✓ tests/r1-http.test.ts (8 tests) 1983ms
   ✓ 1. a bare 'hi' gets a reply
   ✓ 2. the same message with the browser's Origin header gets a reply
   ✓ 3. a proxy that rewrites Host (preview origin) still gets a reply
   ✓ 4. a foreign Origin is rejected with 403
   ✓ 5. a missing notification channel does not break chat
   ✓ 6. a fresh session with no cookies at all gets a reply
   ✓ 7. an old/foreign conversation id falls back to a new conversation
   ✓ 8. health runs a real self-test and passes the required checks

$ npx tsc --noEmit            → 0 errors
$ npx vitest run              → 30 files, 505 tests passed
$ npm run eval                → PASS 100.0% of 260 turns, 0 must-never
$ npm run check:startup       → "Startup configuration OK (required settings present)."
$ (with .env removed)         → exit=1, "VoxRelay cannot start — 2 required setting(s)…"
```

`/api/health` now (real output):

```json
{"status":"ok",
 "checks":[
  {"name":"database","state":"pass","detail":"connected to voxrelay"},
  {"name":"migrations","state":"pass","detail":"4/4 migrations applied"},
  {"name":"schema","state":"pass","detail":"10 tables present"},
  {"name":"encryption","state":"pass","detail":"AES-256-GCM round trip ok"},
  {"name":"sessions","state":"pass","detail":"signed session cookies"},
  {"name":"dialog","state":"pass","detail":"dummy turn replied (Hey! What can I help you with?…)"},
  {"name":"notifications","state":"warn","detail":"NOT CONFIGURED — nothing is emailed; rows wait in the outbox"}],
 "notifications":{"channel":"none","status":"NOT CONFIGURED",
   "queue":{"pending":11,"failed":0,"sent":0}}}
```

## Note on the deployment

`*.e2b.app` is allowed because that is the domain this build is previewed from. In a real
deployment set `APP_ORIGINS=https://your.domain` and the preview rule can be dropped.
