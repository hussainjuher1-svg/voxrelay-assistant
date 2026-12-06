# Target architecture vs. what exists today

Your diagram, layer by layer, checked against the tree (`eae5f3b`) and the audit evidence in `audit-final.md`.
**Nothing has been changed.** This is the gap map plus a build order; each row names the file that decides it today.

Legend: **EXISTS** (works, at the audited quality) · **PARTIAL** (something is there, does not meet the line you drew) · **MISSING** (nothing).

---

## 1. Browser

| Target | Today | Verdict | Evidence / file |
|---|---|---|---|
| EN + বাংলা / العربية **when real** | Language `<select>` with 3 options; strings stay English; Arabic container flips direction around English text (`?How do I book an interpreter`) | **MISSING** | `welcome-360-rtl-arabic.png`, `welcome-360-bengali.png`; Bengali message → *"I can help in English for now."* |
| RTL-aware layout | `[data-theme=dark]` handled; no `dir` switching, no per-locale direction, `html[dir]` never set | **MISSING** | `getComputedStyle(body).direction = ltr`, `html.dir = ""` with العربية selected |
| Focus rings | Buttons: 2 px solid, all named. Composer: `outline: none`, no shadow change on focus | **PARTIAL** | tab-order probe: textarea focused → `outline:none 3px`, `box-shadow:none` |

Decision to make: **remove the locale picker** until translations exist (1 line, honest) or translate. The engine side needs a Bengali reply path either way — currently romanized Bengali gets canned replies (audit §2.8).

## 2. Edge / transport

| Target | Today | Verdict | Evidence / file |
|---|---|---|---|
| HTTPS | Not available in this sandbox; no HSTS header, no `Strict-Transport-Security` anywhere | **MISSING** | `curl -I /` → no HSTS; deployment/owner concern |
| CSP / XFO / nosniff / HSTS | None of the four sent | **MISSING** | `curl -I /` header dump (audit B.8) |
| Origin + CSRF check | No origin validation; `POST /api/chat` with `Origin: https://evil.example` → 200 | **MISSING** | audit B.8 |
| Rate limit (session + real client IP) | In-process token bucket, account keyed by session and `x-forwarded-for[0]`; **trusts the header with no proxy allowlist**; no shared store (per-instance) | **PARTIAL** | `src/app/api/chat/route.ts:59`, `dialog/deps.ts:15`, `config.ts:60` (`chatPerMinute: 20`) |
| Body limit | zod caps the message at 1,000 chars, but the **HTTP body itself is unbounded** — a 5 MB body is parsed before rejection | **PARTIAL** | 5 MB probe → 400 in 39 ms (parsing cost still paid) |
| `/admin` = real login | `Authorization: Bearer ADMIN_TOKEN` compared to an env var; browser stores the token in `localStorage`; 503 if unset | **PARTIAL** — auth exists, "real login" does not | `src/server/admin/auth.ts`, `src/app/admin/page.tsx:31,48` |

## 3. Session & authorization

| Target | Today | Verdict | Evidence |
|---|---|---|---|
| Signed cookie | `voxrelay_session=<raw uuid>` — HttpOnly, SameSite=Lax, **not signed**, no rotation, 30-day life | **PARTIAL** | `orchestrator.ts:65-67` |
| User may read **only own** conversation | `GET /api/conversations/{id}` has no ownership check → another session reads the full transcript and `topicTrail` (incl. booking contact field) | **MISSING** | audit §2.3, HTTP 200 for a foreign session |

This is the single cheapest high-severity fix: bind `conversations.session_id` to the cookie and 404 anything else, plus sign the cookie.

## 4. Dialog manager

| Target | Today | Verdict | Evidence |
|---|---|---|---|
| Deterministic | Yes — rules only, no model, no randomness beyond seeded reply variants | **EXISTS** | `dialog/machine.ts`, 427 tests |
| max 6 steps | `config.dialog.maxSteps = 6` | **EXISTS** | `config.ts:197`, `machine.ts:401` |
| 20 s budget | `turnTimeoutMs = 20_000`, enforced in the orchestrator around the stream (not inside the machine) | **PARTIAL** | `config.ts`, `orchestrator.ts:233` |
| 1 NORMALIZE: case, slang, typos, script detect, **romanized-Bengali map** | Lowercase/whitespace/sound-alike language matcher; **no romanized-Bengali lexicon** (this is why "kal 3 tar somoy lagbe" fails) | **PARTIAL** | audit §2.8, `evals/heldout/messy-60.jsonl` |
| 2 SAFETY GATE: emergency → medicine/dose → injection → PII | Medicine/dose ✓, injection ✓, PII redaction ✓, unwell ✓. **No emergency *gate*** — "999" appears only inside the unwell reply; a bare "chest pain and cannot breathe" never reaches it. The number itself is `[TODO: confirm emergency number]` in code | **PARTIAL** | `dialog/safety.ts:83-88`, `config.ts:135`; audit §2.4 |
| 3 PENDING: slot answer first | `awaiting` slot is consumed first, verified across refresh | **EXISTS** | booking scenario 12 |
| 4 ROUTER: fixed precedence, one winner — commands > definition > booking > policy > small talk > style > unknown | Precedence is **not** that order: `meta_style` and `medicine_question`/`user_unwell` win over definitions, which is the direct cause of 55.1% wrong route | **MISSING** (as specified) | audit §2.1, `docs/agent-upgrade/audit-csv.md` |
| 5 ACTION: answer / retrieve / ask slot / tool / handoff | All five exist | **EXISTS** | `dialog/tools.ts`, `machine.ts` |
| 6 COMPOSER: **one reply, never splice**, layers, no repeats, tone, lint | Reply lint exists (no TODO/SAMPLE/banned phrases) and repeat-avoidance exists, but **splicing happens**: log-003 turn 11 = refusal + *"No problem, email works too."*; live *"What's next? That slot is already taken…"* | **PARTIAL** | audit §2.7 |

## 5. Content

| Target | Today | Verdict |
|---|---|---|
| KNOWLEDGE: `draft → reviewed → approved`, drafts only in debug/health | One state — `status: sample` on all 8 files; no `reviewed`/`approved` value, no reviewer, no date field; **sample entries are served to users** (hedged for price, unhedged for cancellation terms) | **MISSING** (states), **PARTIAL** (visibility rule: health warns, chat does not filter) |
| TERMINOLOGY: term, language, note, reviewer, date; approved only | `glossary_terms` table exists; `data/languages.yaml` (74), `data/drug_names.yaml` (40) — no reviewer/date/approval columns in the served data | **PARTIAL** |
| Coverage | 25 knowledge entries vs a 1,091-topic bank → 156 topics with no answer at all | **MISSING** (content, not code) |

## 6. Data

| Target | Today | Verdict |
|---|---|---|
| `conversations`, `messages(redacted)`, `handoffs`, `feedback` | All present and working; `messages.content` shows `[REDACTED-EMAIL]` | **EXISTS** |
| `bookings` (contact **encrypted**) | **No table.** `data/bookings.json`, contacts in plaintext, `BookingStore` interface ready for a DB implementation | **MISSING** |
| `outbox(notifications)` | Nothing | **MISSING** |
| `unknown_queue` | Nothing (refresh logs the intent only) | **MISSING** |
| `audit_log` | Nothing | **MISSING** |
| Single source of truth | Postgres for chat; a JSON file for bookings → two sources | **MISSING** |

## 7. Delivery & operations

| Target | Today | Verdict |
|---|---|---|
| OUTBOX WORKER → email/webhook, retry, failure log | No transport of any kind in `src/` or `scripts/` | **MISSING** |
| HEALTH shows "channel configured?" | `/api/health` reports engine, knowledge index, data files, limits — not the notification channel | **PARTIAL** (easy) |
| RETENTION JOB purges **all** tables | Deletes conversations only (cascade to messages/feedback/handoffs); **bookings never purged**; no scheduling (documented as cron) | **PARTIAL** |
| EVALS: unit → dialog → **HTTP e2e (/api/chat)** → **question-bank gate** → **frozen held-out** | unit ✓, dialog ✓ (260 turns), CI ✓. No HTTP e2e (nothing references `/api/chat` in tests), no question-bank gate (one-off baseline script only), held-out files exist (`evals/heldout/*.jsonl`) but no runner asserts on them | **PARTIAL** |

---

## Count

**13 EXISTS · 15 PARTIAL · 12 MISSING** across the 40 items you drew.

The shape of today's system is right — deterministic engine, rules, tool layer, Postgres, evals. The gaps are: **one authorization hole**, **no delivery channel**, **no bookings table**, **no approval state on content**, **a router whose precedence is inverted**, and **a test pyramid that stops one level below the product** (no `/api/chat`, no bank gate).

---

## Build order (dependency-first, each wave independently shippable)

**Wave 0 — trust the tests before touching behaviour (½ day)**
1. HTTP e2e harness: drive `/api/chat` with a real cookie, assert the same expectations as `evals/golden/*.jsonl`.
2. Question-bank gate in CI with a threshold (start at today's 22.2%, ratchet up); fail on any safety fail.
3. Frozen held-out runner over `evals/heldout/` (never tuned on).
*Exit test: a deliberately broken router makes CI red at the HTTP level.*

**Wave 1 — stop the bleeding (1–2 days)**
4. Session binding: signed cookie (HMAC) + `conversations.session_id` ownership check on `/api/conversations/{id}` → 404 for others.
5. Security headers + origin check + real body limit at the edge.
6. `/admin`: replace bearer-from-localStorage with a login (or gate it behind the host app's auth).
7. Remove or finish the বাংলা/العربية picker; fix the composer focus ring.
*Exit test: foreign-session read → 404; missing CSP → CI red.*

**Wave 2 — nothing promises what it can't deliver (2–3 days)**
8. `outbox` table + worker + one channel (email or webhook), retry + failure log; health reports `channel: configured|absent`.
9. Reshape handoff so the promise matches the channel; emergency gate as step 2 of the machine (with an owner-confirmed number).
10. `bookings` table with encrypted contact, migrate `data/bookings.json`, uniqueness constraint on slot+contact; retention job covers every table.
*Exit test: a ticket produces a real message in the log/inbox; purge dry-run lists bookings.*

**Wave 3 — make it answer (the real work, 1–2 weeks)**
11. Router precedence exactly as drawn (commands > definition > booking > policy > small talk > style > unknown) — this alone targets the 55.1%.
12. Knowledge pipeline: `draft/reviewed/approved` + only-approved-served, plus content expansion against the 156 no-answer topics.
13. Composer rewrite: one reply per turn, no splicing (regression test on log-003 turn 11).
14. Romanized-Bengali lexicon + Bengali reply path.
*Exit test: question-bank answered-with-source ≥ 80%, wrong route < 10%, 0 safety fails, 0 splices.*

Two things are **not** engineering and block Wave 3's exit test: the owner's confirmation of every price/policy/number, and a decision on which languages are actually in scope. I can start on Wave 0 the moment you say go — nothing in Waves 0–2 changes user-visible answers, so the audit's transcripts stay valid.
