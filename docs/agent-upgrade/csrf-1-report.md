# CSRF-1 — every send failed with `csrf_token_invalid`

**Root cause, one sentence:** the token existed *only* in the `voxrelay_csrf` cookie and the browser had to read it back out of `document.cookie` and echo it, so any environment where that cookie was not stored or not readable sent every message with no token at all — and the rejection path only issued a replacement cookie when the request had none, so the automatic retry re-sent the same dead request forever.

Fix: `src/server/http/csrf.ts` (signed tokens), `src/middleware.ts` (issue into the document + cookie, verify the signature, hand back a fresh token on every rejection), `src/app/layout.tsx` (`<meta name="csrf-token">`), `src/components/chat.tsx` (token from the document, one silent retry, "Start a new chat" when recovery fails), `src/server/health.ts` (csrf self-test), `tests/browser/*` (Chromium e2e), CI step 4b.

---

## 1. Reproduction in a real browser

Harness: Chromium (Playwright) → TLS proxy that rewrites `Host`/`X-Forwarded-*` to the production host → `next start` (production build). The browser URL is the real preview origin, so the origin check, cookie flags and CSRF path are the production ones.

### What worked, and why the report still pointed at the truth

Scenarios 1–5 of the brief (first send, reload then send, two tabs, restart with old cookies, stale cookie) all **passed** on the pre-fix build in this environment. That is the tell: the cookie path works when the cookie arrives. The failure is the class of environment where it does not. Two configurations produce exactly the reported symptom, and both were reproduced against the pre-fix build:

#### A. The proxy drops `Set-Cookie: voxrelay_csrf` (the browser never has a token)

```
GET / status: 200 set-cookie: null
document.cookie: ""

sent "hi" → blocked? true
  UI excerpt: … hi A security check blocked that send That message was blocked by a
  security check. Sending it again should work. Retry th…

traffic:
  → REQ cookie=null x-csrf-token=null sec-fetch-site=same-origin
  ← RES 403 set-cookie=null body={"error":{"code":"csrf_token_invalid","message":"Request blocked","retryable":false}}
  → REQ cookie=null x-csrf-token=null sec-fetch-site=same-origin
  ← RES 403 set-cookie=null body={"error":{"code":"csrf_token_invalid","message":"Request blocked","retryable":false}}
```

#### B. The cookie is stored but script cannot read it

```
jar: ["voxrelay_csrf=c7bded97…"]
document.cookie (as script sees it): ""
UI shows block? true
  → REQ cookie="voxrelay_csrf=c7bded9789204334836188474251e150" csrf=null
  ← RES 403 set-cookie=null            ← no replacement issued: a cookie "existed"
  → REQ cookie="voxrelay_csrf=c7bded9789204334836188474251e150" csrf=null
  ← RES 403 set-cookie=null
```

Both shapes match the user's report exactly: the UI string is the one they quoted, the code is `csrf_token_invalid`, `Retry` cannot help, and a restart cannot help. The HTTP/e2e tests passed throughout because they **carry cookies in a jar themselves** — nothing ever asked a browser to store or expose one.

### Headers on the fixed build, same five scenarios

Through the same proxy, fresh context:

```
GET / status: 200
set-cookie: voxrelay_csrf=db4e2e1eb8abbcb1e8715f1b2b3ba990.Mt1ASNFo882245EWPft1rB2MyJaHeJQOOVL1Igplwvc; Path=/;
            Expires=…; Max-Age=2592000; Secure; SameSite=lax
document.cookie: "voxrelay_csrf=db4e2e1e….Mt1ASNFo…"
<meta name="csrf-token" content="db4e2e1e….Mt1ASNFo…">

→ REQ cookie="voxrelay_csrf=db4e…; voxrelay_session=c0c1…"
      x-csrf-token="db4e2e1e….Mt1ASNFo…" origin=https://3000-…e2b.app sec-fetch-site=same-origin
← RES 200 set-cookie="voxrelay_session=c0c12ece-…; HttpOnly; SameSite=Lax; Secure"
```

And with the cookie stripped (scenario A, the one that used to fail on every message):

```
GET / status: 200 set-cookie: null
document.cookie: ""

→ REQ cookie=null x-csrf-token="8af53c90f0fb2963ebe9a7335b8d6d34.6qu0IQHG1AWokLmWlJM07PRYG1DFGOSvIAe_5U07x6c"
← RES 200 set-cookie="voxrelay_session=d5b368a8-…"
```

No cookie, no problem: the token came from the document and was verified by signature.

---

## 2. What changed (the diff, in prose)

| File | Change |
|---|---|
| `src/server/http/csrf.ts` (new) | `issueCsrfToken()` / `verifyCsrfToken()`: `nonce.signature`, HMAC-SHA256 over `csrf:<nonce>`, secret = `CSRF_SECRET` → `SESSION_SECRET` → per-process random. Stateless, so nothing is tied to a session that can rotate. |
| `src/middleware.ts` | `middleware()` is async. On every request it reuses a cookie token that verifies or mints a new one, publishes it as `x-csrf-token` on the request (for the layout) **and** on the response, and sets the cookie only when the value changed — so two tabs converge on one token. A browser POST must present a token that verifies. `reject()` now always mints a fresh token and returns it in the response header, the body (`error.csrfToken`) and the cookie, with `retryable: true`; `cross_origin` stays non-retryable and now says so. |
| `src/app/layout.tsx` | Renders `<meta name="csrf-token">` from the request header the middleware set. This is the copy that survives a missing cookie. |
| `src/components/chat.tsx` | `readCsrfToken()` order: last token the server handed us → meta tag → cookie. On `csrf_token_invalid` it takes the token from the rejection, retries the same message **once** with a new request id, and if that also fails shows "This chat needs a fresh start" with a **Start a new chat** button (`canRetry: false`, so the button renders). `startNewChat()` forgets the cached token. `cross_origin` no longer offers a pointless retry. |
| `src/server/health.ts` | New required check `csrf`: issue a token, verify it, reject a tampered one and an unsigned one. `/api/health` → `csrf pass — issued a token, verified it, rejected a tampered one`. |
| `tests/browser/{stack,csrf.spec}.ts`, `playwright.config.ts` | Chromium suite, 11 tests, own server + TLS proxy. |
| `tests/r0-security.test.ts`, `tests/r1-harden.test.ts`, `tests/r1-http.test.ts` | `middleware()` is awaited; the CSRF assertions now test the signature contract (unsigned token rejected + replacement returned; signed token accepted with no cookie; rotation recoverable; stale cookie replaced). No assertion was removed — three were added. |
| `.github/workflows/ci.yml` | Step `4b/7` runs `npx playwright install --with-deps chromium && npm run test:browser` next to the HTTP e2e; `test-results/` uploaded on failure. |

Cookie flags: `Secure` whenever the transport is secure — production always, development follows the browser's actual scheme (unchanged from R1-HARDEN, and now irrelevant to correctness because the meta tag works over plain http too).

---

## 3. Playwright output

```
Running 11 tests using 1 worker

  ✓  1 first send of a new visit works (939ms)
  ✓  2 reload, then send works (the token survives a fresh document) (1.0s)
  ✓  3 a stale cookie from an older build is replaced, not fatal (588ms)
  ✓  4 two tabs can both send (1.1s)
  ✓  5 a server restart with the same secret keeps old cookies working (6.5s)
  ✓  6 a rotated secret is recovered silently, not with a dead end (6.3s)
  ✓  7 when recovery fails twice, the user is offered a new chat (667ms)
  ✓  8 works when nothing stores the CSRF cookie at all (the CSRF-1 environment) (1.4s)
  ✓  9 a rejected send is retried once with the token from the rejection (714ms)
  ✓ 10 protection is intact: cross-site and token-less POSTs are still rejected (40ms)
  ✓ 11 the app is reachable at all through the proxy (sanity for every test above) (47ms)

  11 passed (22.8s)
```

**The same suite against the pre-fix sources** (`git stash push -- src/`, rebuild, run):

```
  ✘  1 first send of a new visit works
  ✘  2 reload, then send works
  ✘  3 a stale cookie from an older build is replaced, not fatal
  ✓  4 two tabs can both send
  ✓  5 a server restart with the same secret keeps old cookies working
  ✓  6 a rotated secret is recovered silently…
  ✘  7 when recovery fails twice, the user is offered a new chat
  ✘  8 works when nothing stores the CSRF cookie at all
  ✘  9 a rejected send is retried once with the token from the rejection
  ✘ 10 protection is intact: cross-site and token-less POSTs are still rejected
  ✓ 11 the app is reachable

  7 failed, 4 passed
```

The four that passed on both builds are the ones that describe behaviour the old code got right in a friendly environment (cookie path intact, two tabs, restart with the same secret). I am not claiming they are regression tests for CSRF-1.

---

## 4. Protection is unchanged

| Probe (browser suite, test 10) | Result |
|---|---|
| `POST /api/chat`, `Origin: https://evil.example` | **403 `cross_origin`** |
| `POST /api/chat`, same origin, `Sec-Fetch-Site: same-origin`, **no token** | **403 `csrf_token_invalid`**, body carries a signed replacement |
| `POST /api/chat`, token signed with an older secret | **403**, recoverable |
| token signed with a *different* secret never verifies | `tests/r0-security.test.ts` |

A cross-site form post still cannot set `x-csrf-token` and cannot read the meta tag, so nothing about the double-submit guarantee was traded away — the guarantee is now "a token we signed", not "two strings that match".

---

## 5. Verification log

```
npx tsc --noEmit                      → exit 0
npm test                              → 37 files / 620 tests passed
npm run test:e2e                      → 6/6 (8.8 s)
npm run test:browser                  → 11/11 (22.8 s)
npm run goldens:check                 → 2 files · 31 turns · identical
npm run eval                          → PASS · held-out 25/25 · 59/59
npm run eval:http                     → 63 cases · 222 turns · 0 failed
curl /api/health                      → csrf pass — issued a token, verified it, rejected a tampered one
```

## 6. Left alone on purpose

- No reply text changed, so no golden file moved (guard verified: `goldens OK`).
- The session cookie is still `HttpOnly; Secure; SameSite=Lax`. If a deployment cannot keep *any* cookie, conversations will not persist across reloads — a separate defect from CSRF, not silently fixed here.
- 87 pending outbox rows from the R5 runs were not touched.
