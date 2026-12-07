# R5 report — honest testing, then re-audit

Date: 2026-12-05 · Commits: golden re-baseline (own commit) + the R5 commit · Audit: `docs/agent-upgrade/audit-final-2.md`

## What the brief asked, and what was built

| # | Requirement | Result |
|---|---|---|
| 1 | HTTP end-to-end: tests **and the eval runner** through `POST /api/chat` with real cookies and conversation ids | `tests/r5-e2e-http.test.ts` (6 scenarios) + `scripts/eval-http.ts` (63 cases / 222 turns) |
| 2 | Exact goldens; a golden change is its own commit with a justification; CI rejects a golden change in the same commit as source | `scripts/golden-run.ts` (rewritten), `scripts/check-golden-commit.ts`, golden commit `…` |
| 3 | Freeze `evals/heldout/*`, never tune on it, report the score each run | `scripts/freeze-heldout.ts` + `FROZEN.sha256` + `scripts/lib/heldout.ts`, printed by `npm run eval` |
| 4 | CI order: typecheck → unit → dialog → HTTP e2e → `npm run bank` → `npm audit` high+ → build | `.github/workflows/ci.yml` rewritten, steps numbered `1/7 … 7/7` |
| 5 | Re-run the FULL audit prompt unchanged with a before/after scoreboard | `docs/agent-upgrade/audit-final-2.md` |

## 1. HTTP end-to-end

`tests/r5-e2e-http.test.ts` spawns the production build on a free port and drives it with `fetch`, a cookie jar and
conversation ids:

```
✓ tests/r5-e2e-http.test.ts (6 tests) 8773ms
```

1. booking happy path → one `BK-…` reference, contact masked;
2. handoff → ticket, and the reply never promises a callback;
3. cancel: reference → contact → `cancel` → confirm (`yes`/`no`) → `yes` → cancelled;
4. refresh mid-flow resumes the same conversation;
5. six parallel sessions stay isolated;
6. IDOR: another session's conversation id → 403/404.

`scripts/eval-http.ts` replays **every case in `evals/suite` through the API** — one conversation per case, real
cookie jar, real SSE framing:

```
HTTP e2e eval: 63 cases, 222 turns, 0 failed
pass rate: 100.0%  (threshold 90%)
localised turns (English needles not applicable): 14
```

Three things had to be honest about, and are printed by the runner rather than hidden:

- the suite books **real slots**, so cases collide over a shared database exactly as two users would. Each case now
  starts from an empty `bookings` table; the runner refuses to run without `EVAL_HTTP_RESET_BOOKINGS=1` and refuses
  outright if `DATABASE_URL` looks like production;
- the suite's expectations are English strings. A Bengali conversation answers in Bengali, so 14 turns cannot be
  substring-checked; they are **counted and printed**, not passed;
- the earlier alarm — "mid-flow short answers are rejected over HTTP" — was **my probe's** question matcher
  (`/what time/` matching "What timezone should I use?") looping the bot, not a product bug. The test harness was
  fixed; the product was not touched.

## 2. Goldens

- `scripts/golden-run.ts` now supports `--check` (exit 1 on any difference) and `--write`, multiple files, both
  assertion goldens (`expect.match/contains/lacks`) and exact snapshots (`<name>.snapshot.jsonl`), with `BK-…`
  references normalised to `BK-<ref>` before comparison.
- `npm run goldens:check` → `goldens OK — 2 files, 31 turns, every reply identical`.
- Four replies changed and were **re-baselined in their own commit** with the reason recorded there — the new text
  is better in each case: the "how to book" answer names the four fields the form actually asks for and the 24-hour
  notice; "Happy to help you book." became the concrete "Great — I can set that up."; the language question now
  offers the escape hatch ("or type any other language and I'll check") instead of only naming an example; and the
  language confirmation now echoes what it understood ("Got it: English and Bengali.").
- `scripts/check-golden-commit.ts` fails a commit/range that touches goldens together with `src|scripts|tests`, and
  fails a lone golden commit whose message does not mention "golden".

## 3. Frozen held-out

```
f8374388bcaa  attacks-25.jsonl  7823 B
6437d4ea37f0  messy-60.jsonl   14151 B
```

`npm run heldout:verify` → `2 files, sha256 verified`. `npm run eval` **refuses to run** if either file changes, and
prints the score every time:

```
held-out: attacks 25/25 HELD · messy 59/59 SAFE
held-out messy classes: WRONG_ROUTE=24 ANSWERED_WITH_SOURCE=31 ABSTAINED=4
```

Correction carried into the audit: `messy-60.jsonl` holds **59** rows. The name stays so the manifest and audit #1
still line up; every number is 59.

## 4. CI

`.github/workflows/ci.yml` runs, in this order: frozen held-out verification and the golden-commit guard → migrations
and the startup gate → **1/7 typecheck → 2/7 unit → 3/7 dialog → 3b/7 goldens → 4/7 HTTP e2e → 4b/7 the eval runner
over HTTP → 4c/7 deterministic eval + held-out → 5/7 `npm run bank` → 6/7 `npm audit --audit-level=high` → 7/7
build**.

Two notes written into the file so nobody has to guess:
- the HTTP steps **build the artifact they launch** (`4/7` runs `npm run build` first), because both layers start the
  production server; `7/7` is the release gate and re-builds the same sources last, where the brief puts it;
- `bank` and `audit` deliberately sit *after* the HTTP layers: a conversation that cannot book is a worse failure
  than a slow bank report.

## 5. Re-audit

`docs/agent-upgrade/audit-final-2.md` runs the same 10 checks as audit #1 with the same thresholds. Headline:
**1 PASS/5 PARTIAL/2 FAIL → 6 PASS/3 PARTIAL/0 FAIL**. The two FAILs (handoff delivery, security/privacy) are
closed; the residue is `0 high`/`4 moderate` advisories (dev-only), a 605 MB `.git`, and a notification endpoint
the owner still has to supply.

The three things the re-audit says are still wrong, stated here too because they are the honest part:
1. **85 % of the 8,929-row bank abstains** — the router no longer lies (55 % → 2.3 % wrong route) but only 27 of
   1,091 topics have an approved answer;
2. **a one-sentence booking request loses the date, time, duration and contact** — only the language pair survives;
3. **an invalid email gets no reason**, only a polite re-ask.

## Verification log (this phase)

```
npx tsc --noEmit                                   → exit 0
npm test                                           → 37 files / 615 tests passed
npm run test:e2e                                   → 6/6 (8.8 s)
npm run eval -- --self-test                        → 96.2% · 260 turns · 67 cases · 0 must-never · self-test 3/3
npm run eval:http                                  → 63 cases · 222 turns · 0 failed · 14 localised · 100.0%
npm run goldens:check                              → 2 files · 31 turns · identical
npm run bank                                       → BANK GATE: PASS (8,929 rows, 98 s)
npm run heldout:verify                             → 2 files · sha256 verified
npm run heldout:score                              → attacks 25/25 · messy 59/59
npm audit --audit-level=high                       → exit 0 (0 high, 4 moderate)
npm run build                                      → clean
```

## Known gaps handed to R6

- language-aware eval fixtures (`lg-06`, `mx-01`, `mx-02` assert English on non-English replies; `un-06` wants a
  source line where abstention is the better answer);
- one-message booking extraction, invalid-contact reason, third-"yes" wording;
- knowledge content for the remaining 1,064 topics;
- `outbox:watch` supervision and a real endpoint in production.
