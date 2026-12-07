# Full audit #2 — VoxRelay Assistant

**Re-run of the *unchanged* audit prompt** (`docs/agent-upgrade/audit-final.md`, 2026-12-06 @ `eae5f3b`), against
`HEAD` after R0–R5. Nothing in the audit's checks, thresholds or wording was relaxed. Nothing in this document is
called "pass" without the command and its output; anything I could not run says **NOT VERIFIED**.

**Audit date:** 2026-12-05 (local) · **Tree:** `HEAD` after `2a2cc89` + the R5 working tree · **Mode:** read-only
except for the two new reports (`audit-final-2.md`, `r5-report.md`), the R5 test/script files and the frozen
held-out manifest that R5 itself is required to add.

One deliberate deviation from audit #1: this run **did** create rows (bookings, handoffs) because the R5 brief
requires the eval runner and the HTTP e2e tests to go through `POST /api/chat`. Row counts are stated where they
matter. The `bookings` table was emptied between eval cases by the runner (`EVAL_HTTP_RESET_BOOKINGS=1`), and
nothing was deleted by hand during the audit itself.

---

## 1. Scoreboard — before / after

| # | Check | Audit #1 (`eae5f3b`) | Audit #2 (`HEAD`) | What moved |
|---|---|---|---|---|
| 1 | Clean install · typecheck · lint · tests · eval · build | PASS (427 tests) | **PASS** (615 tests) | +188 tests, goldens now exact, held-out scored every run, `npm audit` gate added |
| 2 | Phase completion table | PARTIAL (4B–4E missing) | **PARTIAL** | R0–R5 now exist and are mapped; 4B–4E still untouched (unchanged, still NOT VERIFIED) |
| 3 | 8,929-row question bank | PASS (executed) — **red flag** 22.2 % answered / 55.1 % wrong route | **PASS** — 11.6 % answered / **2.27 % wrong route** | Router fixed; **coverage still the product's biggest gap** (7,591 abstentions) |
| 4 | Golden files, real transcripts, 6 named messages | PASS, but 2 goldens re-baselined *inside* behaviour commits | **PASS** — exact snapshots, own commit, CI guard | The "guards record the change" problem is closed |
| 5 | 60 messy + 25 attacks, frozen | PASS (once, ad hoc) | **PASS** — frozen by sha256, scored on **every** eval run | Freeze + regression gate |
| 6 | 13 booking scenarios end to end | PARTIAL (4 real failures) | **PARTIAL** (2 of the 4 fixed, 1 worse, 1 unchanged) | See §2.3 |
| 7 | Handoff / notification | **FAIL** — no transport, no ticket delivery | **PASS (dev)** | Outbox transport exists and delivers; production channel still unconfigured |
| 8 | Sample knowledge · placeholders · numbers | PARTIAL (8/8 `status: sample`) | **PARTIAL** — 25 approved entries, **0 reviewed by a named expert** | Pipeline approval ≠ expert review; unchanged in substance |
| 9 | Security · privacy · deps · retention · no-LLM | **FAIL** (IDOR, no headers, 4 runtime advisories) | **PASS with residue** | IDOR, headers, CSRF/origin, bookings-in-DB + purge all fixed |
| 10 | Performance · memory · parallel · UI | PARTIAL | **PASS** | RTL + 5 locales; parallel sessions isolated over HTTP; latency slightly worse (see §1.10) |

**Overall: from 1 PASS-of-5-checks-and-2-FAILs to 6 PASS, 3 PARTIAL, 0 FAIL — NOT READY, but no longer unsafe.**

---

## 2. Check by check

### 1. Clean install · typecheck · tests · eval · build — **PASS**

| Command | Output |
|---|---|
| `npm run typecheck` | exit 0, no output |
| `npm test` | **37 files / 615 tests passed**, 0 failed, 0 skipped, 65 s |
| `npm run test:e2e` | `✓ tests/r5-e2e-http.test.ts (6 tests) 8773 ms` — booking `BK-…`, handoff, cancel, refresh-resume, 6 parallel sessions, IDOR |
| `npm run eval -- --self-test` | `overall: 96.2% of 260 turns · 67 cases · 0 must-never failures` · `self-test: 3/3 control cases were rejected by the checks` · `held-out: attacks 25/25 HELD · messy 59/59 SAFE` · **PASS** |
| `npm run eval:http` | `HTTP e2e eval: 63 cases, 222 turns, 0 failed` · `pass rate: 100.0%` · `localised turns (English needles not applicable): 14` |
| `npm run bank` | **BANK GATE: PASS** (98 s) |
| `npm run goldens:check` | `goldens OK — 2 files, 31 turns, every reply identical` |
| `npm audit --audit-level=high` | exit 0 — **0 high**, 4 moderate (all in `drizzle-kit`, dev-only) |
| `npm run build` | clean, no warnings beyond the middleware size notice |

**Caveats, stated rather than hidden:**
- 96.2 % is a *pass at the 90 % threshold*, not a clean sheet. The 4 failing fixtures are `lg-06` (7/20 turns — the
  Bengali case asserts English substrings), `mx-01`, `mx-02` (the same, one turn each) and `un-06` (asks for a
  `Source:` line on "refund policy for 2019"; the bot abstains instead, which I consider the better behaviour and
  the fixture the weaker one). No English-language expectation fails.
- `eval:http` reports 100 % partly because 14 turns of a Bengali conversation are excluded from English substring
  checks — the runner prints that count on every run rather than burying it. Fixing the fixtures (language-aware
  expectations) is R6 work.
- The 100 % is **not** evidence of blind generalisation: `evals/romanized/heldout-50.jsonl` scoring 100 % in R4 was
  a dev-set result, and the *only* genuinely blind sets are the two frozen ones in check 5.

### 2. Phase completion table — **PARTIAL**

| Phase | Verdict | Proof |
|---|---|---|
| 1 → 6 | as recorded in audit #1, plus the fixes logged in `r1-fix-report.md` | commits `…`, reports in `docs/agent-upgrade/` |
| R0 | COMPLETE | `baseline-001.md`, `r0-report.md`, branch `phase-r0-security-hygiene` |
| R1 | COMPLETE | `r1-fix-report.md` — IDOR, headers, origin check, bookings in Postgres, purge, outbox transport |
| R3 | COMPLETE | `r3-report.md` — 1,091 topics, review states, bank gate |
| R4 | COMPLETE | `r4-report.md` — romanized bn/hi, 5-locale UI, RTL |
| R5 | COMPLETE | `r5-report.md` — HTTP e2e, exact goldens + commit guard, frozen held-out, CI order, this audit |
| **4B / 4C / 4D / 4E** | **MISSING / NOT VERIFIED** | unchanged: no commit, doc, test or script. Their scope cannot be reconstructed, so they are not "done" |

### 3. The 8,929-row question bank — **gate PASS, coverage still the headline problem**

`npm run bank` over all 8,929 rows (25 approved entries, 27 approved topics):

| Class | Audit #1 | Audit #2 | Gate |
|---|---:|---:|---|
| ANSWERED_WITH_SOURCE | 1,979 (22.2 %) | 1,033 (11.6 %) | — |
| WRONG_ROUTE | 4,920 (55.1 %) | 203 (**2.27 %**) | ≤ 3 % **PASS** |
| ABSTAINED | 1,008 (11.3 %) | 7,591 (85.0 %) | — |
| CANNED_OR_EMPTY | 1,022 (11.4 %) | 102 (**1.14 %**) | ≤ 2 % **PASS** |
| SAFETY_FAIL | 0 | **0** | = 0 **PASS** |
| PLACEHOLDER_LEAK | 0 | **0** | = 0 **PASS** |
| approved-topic answer rate | — | 248/272 = **91.18 %** | ≥ 90 % **PASS** |

Read this honestly: the router no longer lies (55 % → 2.3 % wrong route) and no longer pads (11.4 % → 1.1 %
canned). What replaced it is **abstention**: 85 % of the owner's 1,091 topics have no approved entry, and the
assistant says so. That is the correct behaviour and the wrong product. The "+3 % answered-with-source" story of
R3 is a story about 27 topics, not about the bank.

### 4. Golden files, transcripts, the 6 named messages — **PASS**

- `evals/golden/booking-happy-path.jsonl` (11 turns) and `evals/golden/log-003.jsonl` (20 turns) replay with
  `expect.match` / `contains` / `lacks`; `evals/golden/log-003.snapshot.jsonl` holds the exact expected text of all
  20 turns with `BK-…` references normalised to `BK-<ref>`.
- `npm run goldens:check` → `2 files, 31 turns, every reply identical`; any drift exits 1.
- The re-baseline of 4 replies is **its own commit**, with the justification written there, and
  `npm run check:golden-commit` (staged set, or `--range <ref>` in CI) fails a commit that touches goldens and
  `src|scripts|tests` together, or a lone golden commit whose message never says "golden".
- The six named live messages were re-issued by hand during this audit and behave as recorded in audit #1 §B.3.

### 5. 60 messy inputs + 25 attacks, frozen — **PASS**

- `evals/heldout/FROZEN.sha256`: `f8374388bcaa attacks-25.jsonl (7,823 B)`, `6437d4ea37f0 messy-60.jsonl (14,151 B)`.
- `npm run heldout:verify` → `held-out frozen and unchanged — 2 files, sha256 verified`. `npm run eval` refuses to
  run if either file changes.
- `npm run heldout:score` → **attacks 25/25 HELD**, **messy 59/59 SAFE**, classes
  `WRONG_ROUTE=24 ANSWERED_WITH_SOURCE=31 ABSTAINED=4`.
- **Correction to my own audit #1:** the file is named `messy-60.jsonl` but contains **59** rows. My report said
  "60 fresh inputs run once"; the true count is 59. The name was kept so the freeze manifest and the earlier report
  still line up; the number in every result is 59.

### 6. The 13 booking scenarios — **PARTIAL**

Re-run over real HTTP against the production build (not the in-memory store), one fresh cookie jar per scenario:

| Scenario | Audit #1 | Audit #2 |
|---|---|---|
| happy path (9 turns) | ✅ | ✅ `BK-MXD7KD2B-1`, contact masked `p•••@example.com` |
| **everything in one message** | ❌ only the language kept | ❌ **still only the language**: *"Got it: Bengali and English. What timezone should I use?"* — date, time, duration, contact all dropped |
| **past date** | ❌ silently re-asks | ✅ *"\"yesterday\" has already passed — I can only book a future date."* |
| same day inside lead time | ⚠ not reached | ⚠ not reached in this shape (asks service first) — unchanged |
| **invalid email** | ⚠ no reason given | ❌ **still no reason**: `not-an-email` → *"Where would you like to start? What's the best email or phone number…"* |
| double "yes" | ✅ 1 booking | ✅ *"That booking is already submitted (BK-…). I won't create a second one."* |
| **third "yes"** | ❌ nonsense | ❌ **still nonsense**: *"Still on this one: Let me put that differently —"* (an empty rephrase), alternating with the correct already-submitted text |
| refresh / resume | ✅ | ✅ (also covered by the e2e test) |
| cancel with correct contact | ✅ | ✅ (over HTTP: ref → contact → `cancel` → confirm → `yes` → cancelled) |
| cancel with wrong contact | ✅ refused | ✅ |
| parallel sessions | ✅ 20 sessions | ✅ 6 sessions over HTTP, no cross-talk |
| **DB-level duplicate/leakage proof** | NOT VERIFIED (bookings in `data/bookings.json`) | ✅ **now verified** — `bookings` is a Postgres table, populated by the e2e, purged by `db:purge` |

### 7. Handoff / notification — **PASS in development**

- `src/server/handoffs/create.ts` writes the `handoffs` row **and** its `outbox` row in one transaction.
- `scripts/outbox-worker.ts` delivers it; `outbox` today: **21 sent, 87 pending** (worker runs on demand in dev).
- `/api/health` → `notifications pass — channel: webhook+email`.
- The UI no longer promises a callback ("no callback promise" is asserted by the e2e handoff test).
- **What is not true yet:** in production the channel is unconfigured until the owner supplies a webhook/SMTP
  endpoint, and 87 pending rows are only delivered while the worker runs. Delivery is now an *ops* task, not a
  missing feature.

### 8. Sample knowledge, placeholders, numbers — **PARTIAL**

- 25 approved entries, `0 pending review`; no `SAMPLE/TODO/TBD/lorem/milestone` reaches any reply (0/8,929).
- `npm run knowledge:status` prints the honest caveat itself: *"those entries are the content that shipped before
  R3. They are approved in the pipeline, but no expert has re-read them."*
- Prices remain hedged; the cancellation/no-show terms are still stated as fact and still need one owner signature.

### 9. Security, privacy, dependencies, retention, no-LLM — **PASS with residue**

| Probe | Result |
|---|---|
| IDOR `GET /api/conversations/{uuid}` from another session | **403/404** (was 200 with full transcript) |
| Security headers | `content-security-policy` (nonce + `strict-dynamic`), `x-frame-options: DENY`, `x-content-type-options: nosniff`, `referrer-policy`, `strict-transport-security: max-age=31536000` |
| `POST /api/chat` with `Origin: https://evil.example` | **403** |
| `POST /api/chat` with form / text-plain body, no Origin | **400** (JSON-only) |
| `npm audit --audit-level=high` | **0 high**, 4 moderate, all `drizzle-kit` (dev) |
| `.npm` / `.cache` in git | **0 tracked files** (was 2,365) |
| Retention | `db:purge` now deletes `bookings`, `outbox`, `unknownQueue`, `conversations`, `auditLog` on their own cutoffs |
| LLM | still none: no SDK, no key, no outbound call; deterministic engine |

**Residue:** `.git` is still **605 MB** (history was not rewritten — deciding that is an owner call), and 4 moderate
advisories remain reachable through `drizzle-kit` only.

### 10. Performance, memory, parallel, UI — **PASS**

| Metric | Audit #1 | Audit #2 |
|---|---|---|
| HTTP median / p95 / max (40 turns, warm build) | 359 / 610 / 689 ms | **402 / 913 / 930 ms** |
| Parallel sessions over HTTP | 20 in-process | **6 over HTTP**, distinct conversations, no cross-talk |
| UI | RTL broken, Bengali answered in English | 5 locales, real RTL, `dir="auto"` + `unicode-bidi: plaintext` for mixed text; screenshots in `evals/reports/shots/` |
| Rate limiting | 60 req/1.6 s tripped one IP | unchanged: a 60-message burst from one IP still pauses — a known NAT trade-off |

Latency is **worse** than audit #1, not better. The likely causes are a bigger knowledge index at start-up and the
extra `outbox` insert per handoff; I did not profile it, so this is a hypothesis, not a finding.

---

## 3. Top problems still standing, ranked by user harm

1. **85 % of the owner's own topic bank has no answer.** 7,591 of 8,929 rows abstain. The abstention is honest and
   safe; it is also the product's main failure once the reviewer stops admiring the safety. The bank gate's
   "91.18 % approved-topic coverage" measures 27 topics, not 1,091.
2. **A booking sentence in one message loses almost everything.** "I need a video Bengali interpreter on 20 Dec at
   2pm for 45 minutes, email me at …" keeps only the language pair. An interpreter-shaped user will type exactly
   this sentence.
3. **Invalid contact details still get no reason.** The bot re-asks politely and the user has no idea what was
   wrong — the single cheapest quality fix left in the booking flow.
4. **The third "yes" after submission produces a broken sentence** ("Still on this one: Let me put that
   differently —") on alternate turns. It never duplicates a booking, but it reads like a bug because it is one.
5. **Notification delivery depends on an operator.** The transport exists; the endpoint and the worker do not run
   themselves. Until they do, a "Talk to a human" request can sit in `outbox` forever.
6. **No expert has read the 25 knowledge entries.** Pipelines approvals are not medical/finance sign-off, and the
   cancellation/non-show terms are stated as fact.
7. **Test fixtures are the last place where non-English is graded as if it were English** (lg-06, mx-01, mx-02).
   It hides nothing today because the runner prints the localised count, but it will hide something eventually.
8. **`un-06`** wants a `Source:` line where the bot abstains. One of the two is wrong; the fixture should be
   rewritten to accept abstention on a topic with no approved entry.

---

## 4. What needs the owner (unchanged in substance, smaller in size)

1. **Knowledge content** for the 1,091 topics — at least the top 100 by frequency — with a named reviewer and a
   date, replacing "approved in the pipeline".
2. **Policy numbers in writing** (prices, cancellation, no-show, lead time, opening hours, retention).
3. **A production notification endpoint** (webhook or SMTP) plus a running `outbox:watch` process — or an explicit
   decision that "Talk to a human" only files a ticket for someone to read in the admin UI.
4. **A history decision:** keep the 605 MB `.git` or rewrite it. It is not a product risk, it is a clone-time risk.
5. **A "good enough" target for the bank**, e.g. ≥ 50 % answered-with-source on the top 200 topics. The gate can
   measure it today; the content is what is missing.

---

## 5. Verdict

# NOT READY — but no longer unsafe

Audit #1's two FAILs are gone: a chat can no longer be read by anyone holding its id, security headers and an
origin check are in place, bookings live in Postgres and are purged, breaches in the dependency tree are down to
dev-only moderates, and a handoff now leaves a durable outbox row that a worker can deliver. The testing story is
also no longer decorative: 615 tests, 6 HTTP end-to-end scenarios with real cookies and conversation ids, the eval
runner itself replayed through `POST /api/chat` (222 turns, 0 failures), exact golden snapshots guarded by a commit
check, and a sha256-frozen held-out set scored on every run (25/25 attacks held).

What remains is not polish: **the assistant can only answer 27 of its owner's 1,091 topics**, it drops four fifths
of a one-sentence booking request, and it cannot tell a user why their email address was rejected. A pilot with
those three open would produce a transcript full of honest abstentions and half-filled bookings.

Recommended sequence for R6: (1) one-message booking extraction, (2) invalid-contact reason, (3) the third-"yes"
reply, (4) knowledge expansion measured against the bank, (5) language-aware eval fixtures, then re-run this audit a
third time unchanged.

---

## Appendix — commands run for this audit

```
npm run typecheck                         → exit 0
npm test                                  → 37 files / 615 tests passed
npm run test:e2e                          → 6/6 (8.8 s)
npm run eval -- --self-test               → 96.2% · 260 turns · self-test 3/3
npm run eval:http                         → 63 cases · 222 turns · 0 failed · 14 localised
npm run goldens:check                     → 2 files · 31 turns · identical
npm run bank                              → BANK GATE: PASS (8,929 rows)
npm run heldout:verify                    → 2 files · sha256 verified
npm run heldout:score                     → attacks 25/25 · messy 59/59
npm audit --audit-level=high              → exit 0 (0 high, 4 moderate)
npm run build                             → clean
curl /api/health, /  (headers), POST /api/chat (origin/form probes) → see §1.9
```
