# R8 — the unified corpus, measured

_Step 0 baseline: `b09ec68`. This report is the record of what was built, what was
measured, and what was rejected because the measurement said so._

Everything below is a real run in this workspace. Where a number comes from a gate
report, the file is named; where it comes from a script, the command is printed.

---

## 1. What R8 was supposed to do

From `MASTER-REPORT.md` §20.1: one corpus over the approved `knowledge/*.md`
plus any `knowledge/imported/*.json` quoted sources, with approved winning ties;
BM25F with per-field weights; an evidence rule (≥2 non-generic matched terms or
an exact multi-word phrase) so that `"note-taking"` cannot be answered with
`"history taking"`; an extractive reader returning contiguous 1–3 sentence spans
from `body` only, never inlining headings; 2-entry comparison extracts for
`vs` / `difference`; Damerau–Levenshtein spelling repair with an echo; a MiniLM
reranker behind a flag, off by default, so p95 stays under 150 ms; and `"I
didn't follow"` only when retrieval returns nothing **and** no recognizable term
was found.

The brief also said: build it behind a clean module and do not add retrieval
complexity to `machine.ts`. That held — `machine.ts` is untouched by R8 beyond
being told to keep its existing definition path.

## 2. What exists now

| file | what it is |
| --- | --- |
| `src/server/assistant/knowledge/corpus.ts` | the index (approved + quoted), BM25F with field weights, the anchoring rule, the extractive reader, the comparison extract, `repairQuery`, `damerau`, `corpusStats` |
| `knowledge/retriever.ts` | runs `repairQuery` before tokenizing, records `repairedFrom` / `repairedWords`, adds `contrastFirstSide()` and raw-score-first sorting for `X vs Y` |
| `knowledge/answer.ts` | the echo, the second chance (off by default, `R8_CORPUS=1`), `KNOWLEDGE_RERANK` |
| `tests/r8-corpus.test.ts` | 16 tests: distance, repair safety, field weighting, level tiebreak, reader, flags |
| `tests/r7-modes.test.ts` | 3 of the 4 `it.fails` converted to real tests |
| `scripts/r8-validate.ts` | the 70/30 split, the 200-row hand-judge sheet, 150 two-turn conversations, the worst 30, latency |
| `scripts/bank-gate.ts` | `BANK_DUMP=` writes every row with its reply (additive; no threshold moved) |

The pieces are real. What follows is the part that matters: they are **not** all
switched on, and the reason is a measured regression, not caution.

## 3. The bank, before and after

Full runs, 8,929 rows, gate JSON written each time.

| run | answered | WRONG_ROUTE | CANNED | approved topics |
| --- | --- | --- | --- | --- |
| step 0 (`b09ec68`) | 1057 / 11.84% | 2.36% | 1.10% | **268/288 = 93.06%** |
| R8 repair only (**shipped**) | **1082 / 12.12%** | **2.28%** | **0.83%** | **268/288 = 93.06%** |
| R8 repair + corpus second chance | 1170 / 13.10% | 2.22% | 1.47% | 260/288 = **90.28%** |

Shipped: **12.12%** overall in-scope (−1 +25 rows answered, no approved-topic
loss, wrong routes down 7 rows, canned down 24 rows).

### 3.1 Why the bigger number was refused

The second chance answered 113 more rows and cost 8 approved topics. I dumped
both runs row by row (`BANK_DUMP=`) and diffed them. The failures were not
marginal:

```
VX-3488  medical interpreter role  ::  What are the key facts about medical interpreter role …
  repair-only : I don't have that term yet — "medical interpreter role" isn't in the approved material…
  corpus on   : (showing results for "medical interpreter rule" …) In…      ← the query was rewritten
                                                                             into a different question
VX-3577  interpreter introduction  ::  What does interpreter introduction mean?
  repair-only : I don't have that term yet — …
  corpus on   : Open the booking form, pick the language pair, date, time …  ← the booking steps
```

Two separate defects, both found only because the diff was row-level:

1. **The repair was rewriting real words.** `role → rule`, `site → sight`,
   `reserve → receive`. Two edits are only allowed for domain terms, but a
   four-letter English word is inside one edit of another real word almost by
   construction. Fixed by requiring **six letters** before any repair; four- and
   five-letter words are left alone even when a neighbour exists. That is why
   `what is site translation` is still an `it.fails`: the homophone table it
   needs is a human decision, and inventing one would be inventing content.
2. **The second chance was confidently wrong.** "interpreter introduction" is
   not in the approved material, and the honest answer is to say so. Instead the
   corpus reached the booking-steps entry — two shared words, both of them
   generic. Tightening (two *anchored* terms, not one; phrase required
   otherwise) did not move the number at all, because the wrong answers were
   coming from the entries whose keywords are genuinely broad.

So the second chance is gated by `R8_CORPUS=1`, default **off**, with the
evidence written above the flag in `answer.ts`. The index, the scorer and the
reader ship; the serving gate does not, yet.

### 3.2 Why the ambiguity question was also switched off

`repairQuery` can detect a genuinely ambiguous tie, and answering `Did you mean
“a” or “b”?` is the right instinct for `dose` / `does`. Measured, it fired on
68 bank rows with the same sentence — which is precisely what the gate's
`CANNED_OR_EMPTY` check exists to catch. It is now behind `R8_ASK_AMBIGUOUS=1`
and the detection is still unit-tested.

## 4. The four `it.fails` in `tests/r7-modes.test.ts`

| case | state |
| --- | --- |
| `sight translaton` | **fixed** — repaired to `sight translation`, `services#sight-translation` |
| `sight vs simultaneous` | **fixed** — contrast sort, first side wins |
| `simultaneous vs consecutive` | **fixed** — same |
| `what is site translation` | **still expected to fail**, deliberately: `site` is a real word one edit from `sight`; silent repair would rewrite a real question. Needs a homophone table with a reviewer's name on it |

`npx vitest run` reports these as `10 passed | 1 expected fail` — the fail stays
visible, as the brief requires.

## 5. Validation artefacts

`npx tsx scripts/r8-validate.ts` (with `BANK_DUMP=` pointing at the shipped run)
writes `docs/agent-upgrade/r8-validation/`:

| file | contents |
| --- | --- |
| `split.csv` | 70/30 sha256 split: **6,333 tune / 2,596 locked**, keyed on row id |
| `sample-hand-judge.csv` | **200 rows**, even stride through the topic-sorted bank, with `verdict` / `why` / `reviewer` / `reviewed_at` **empty** |
| `multi-turn.csv` | **150 two-turn conversations**, each with both replies |
| `worst-30.csv` | the 30 worst non-answered rows with the reason |
| `latency.json` | `p50 4.01 ms · p95 7.42 ms · p99 12.99 ms · max 16.78 ms` over 500 real retrievals |

Honesty about these:

- The 200-row sheet is **not scored**. Whether an answer is right is the human
  step the whole product is built around, and I am not going to fill in a
  `verdict` column myself. What the sheet gives a reviewer is a stratified,
  reproducible sample instead of "read 8,929 rows".
- `multi-turn.csv` is a regression net, not a pass/fail measure. It exists so the
  next change can be diffed against it.
- The 30 worst failures are below, quoted from the dump.

### 5.1 The 30 worst failures (all `CANNED_OR_EMPTY`)

All thirty are the same defect, and it predates R8 — it is identical in the
step-0 dump:

```
VX-1305  heart    What does heart mean?
  → Everything heard in a session stays in the session, and interpreters do not
    share session content outside the assignment …
VX-3065  seizure  What does seizure mean?
  → Everything heard in a session stays in the session, …
```

A one-word medical question is matching a long confidentiality paragraph whose
only overlap is function words. The gate classifies it as canned, which is
correct: the same paragraph is served across many topics. This is the top open
defect and it is **not** an R8 regression — it is the strongest argument for
switching the corpus second chance on *once its gate is good enough*, because
the corpus knows `heart` is not in the approved material and would abstain. It
is recorded here rather than silently fixed, because fixing it means touching
the lexical path that R7 froze and R8 was told not to rewrite.

## 6. Latency

`p95 = 7.42 ms` over 500 real retrievals, against a 150 ms budget. There is
headroom for a reranker; there is no reranker.

**The MiniLM reranker is not present.** There are no weights in this repo and the
brief forbids runtime network calls, so there was nothing to load. Rather than
fake a second BM25 pass and call it a reranker, `KNOWLEDGE_RERANK` exists, and
when it is set the module logs `knowledge.rerank_unavailable` once and the BM25F
order stands. That is the whole feature: a flag that tells the truth.

`corpusStats()` is `{ approved: 30, source_quoted: 0, terms: 607, sentences: 59 }`.
`knowledge/imported/` is empty, so the approved-beats-quoted tiebreak is tested
against a hand-built corpus in `tests/r8-corpus.test.ts`, not against real data.
The quoted level remains unexercised until sources with a clear licence are
placed in `data/sources/`.

## 7. The forty-question baseline, re-run

`npx tsx scripts/r8-baseline.ts --print` — before: 16 with source, 5 abstained,
2 refused. After: **17 with source, 6 abstained, 3 refused**. The extra abstain
and the extra refusal are the point: three of the forty are questions the system
should not answer, and one more of them is now recognised as such.

Real transcripts (unchanged from the run):

```
d02  what is simultanious interpreting
     (showing results for “simultaneous” for “simultanious”)
     Currently listed as: simultaneous interpreting is …

d05  explain the difference between interpreting and translation
     Interpretation is spoken and happens in real time, while translation is
     written text worked on after the fact. …
```

## 8. Gates

See the transcript pasted with the commit: `typecheck`, `vitest`, `eval`,
`goldens:check`, `lint:replies`, `bank`, `test:http`, `playwright`,
`sheets:topics:check`, `r8-baseline --print`.

## 9. What I did not do, and why

- **Did not** switch the corpus second chance on. Measured cost: 8 approved
  topics and a canned count of 1.47%. It stays available and off.
- **Did not** build a homophone table (`site` → `sight`). That is content, and
  content comes from a human with a name and a date.
- **Did not** hand-judge the 200-row sample. The sheet is there for the person
  whose job it is.
- **Did not** invent a reranker. The flag says it is unavailable; that is more
  useful than a second BM25 pass wearing its name.
- **Did not** fix the `heart` / `seizure` lexical match. It is out of R8's
  declared scope (R7 froze that path) and it is the first thing I would fix
  next, with the corpus as the abstain backbone.

---

# R8.2 — the embedding layer, the live transcript, and the accessibility gate

Second pass on the same corpus work, with the architectural direction sharpened:
**local semantic embeddings + BM25F hybrid + clean routing, zero LLM, p95 < 50 ms.**

## A. The embedding engine

`models/Xenova/all-MiniLM-L6-v2/` — the INT8 quantized ONNX build (23 MB) is in
the repo. `knowledge/embeddings.json` (155 KB) holds one 384-dimension vector per
corpus entry, built by `npm run embed:index` from the same text retrieval scores.

| piece | file |
| --- | --- |
| model singleton, local-only load, cosine, query cache | `src/server/assistant/knowledge/embeddings.ts` |
| hybrid score (`0.6 × BM25F saturation + 0.4 × cosine`), staleness check | `knowledge/corpus.ts` (`searchCorpus`, `semanticText`, `SEMANTIC_CONFIRM`) |
| index rebuild | `scripts/embed-index.ts` (`npm run embed:index`) |
| async edge that embeds the query | `runAssistant`, `runBank` (`prepareQuery`) |
| tests | `tests/r8-embeddings.test.ts` (10) |

Three rules this layer keeps, each with a test or a line of code rather than a
promise:

1. **No network.** `allowRemoteModels = false`, `localModelPath = ./models`.
   A missing model directory makes the layer report itself unavailable
   (`semanticStatus().enabled === false`) and retrieval stays lexical.
2. **No LLM.** It is an encoder. Nothing is generated by it.
3. **No stale index.** A sha256 signature over `id\ntext` is recorded at build
   time. Add a knowledge entry without re-running `embed:index` and the semantic
   score is switched off (the file says so) instead of ranking today's entries
   against yesterday's vectors.

**Latency, measured (500 bank questions, warm): `p50 8.00 ms · p95 11.76 ms ·
p99 20.25 ms` for `prepareQuery()` + the full knowledge pass.** The one 561 ms
sample is the first call, which loads the model; `warmEmbedder()` now starts that
load in the background on the first request. Both numbers are inside the 50 ms
target and far inside the 150 ms ceiling.

## B. What the semantic score is allowed to do — and what it is not

This is the part where the measurement changed the design, twice.

**Attempt 1 — cosine as evidence (`≥ 0.5` admits an entry on its own).**
Bank: 1,110 answered (up from 1,082), but canned 143 and approved topics back to
260/288. The rows it answered wrongly:

```
VX-3577  interpreter introduction :: What does interpreter introduction mean?
  → Open the booking form, pick the language pair, date, time …
VX-4161  interpreter no-show     :: What does interpreter no-show mean?
  → Open the booking form, pick the language pair, date, time …
```

In a 30-entry corpus where almost every entry talks about interpreters, every
sentence containing "interpreter" is close to every other one. Similarity was high
for entries that had nothing to do with the question.

**Attempt 2 — cosine required as confirmation (`≥ 0.35`) on lexically-anchored
matches.** No change at all: the rows above pass lexical anchoring too ("interpreter"
is in the booking entry's keywords). The problem was never the threshold.

**Attempt 3 (shipped) — embeddings rank, they do not admit.** Evidence stays
lexical: ≥2 anchored terms or an exact phrase. Cosine reorders the candidates that
already passed, which is what fixed the two `vs` cases and what keeps
`note-taking` away from `history taking` (asserted in `tests/r8-embeddings.test.ts`).

The remaining wrong answers come from the corpus second chance itself, which is
still **off by default** (`R8_CORPUS=1` to enable). Three measured variants of it
are recorded in §3 of this report; none held 93.06% on approved topics.

## C. The live transcript

Four turns, replayed in `tests/r9-live-transcript.test.ts`:

| turn | before | after |
| --- | --- | --- |
| 1 · "What languages do you support?" | answered | answered (English, Bengali, Arabic confirmed + 71 on request) |
| 2 · "i need spanish and english" | **"Sorry, I keep missing this…"** | "English is confirmed. I don't have Spanish interpreters confirmed yet. I can send a request and the team will check. Want that?" — languages pre-filled |
| 3 · "just do that and i need that very much" | **"Did you mean nothing yet or no?"** | booking starts, languages kept, asks the setting |
| 4 · "is the interpreter are certified and qualified…" | **"Great — I can set that up." + same question** | honest miss from the approved material, booking still alive |

Turn 2 is a registry lookup (`data/languages.yaml`), not content: the sentences are
the ones the booking flow already uses (`onRequestSentence`, `supportedList`).
Turn 3 accepts a **padded** yes (`isAffirmativeCue`) only where an offer is on the
table — the strict `AFFIRM` test still governs everything else.

Turn 4 is the honest one, and it is a gap in the *material*, not the code: there is
no approved statement about certification or qualifications anywhere in
`knowledge/*.md`. The reply declines and offers a human. The test asserts
"answered from a source **or** honest miss" and tightens to the former the day a
reviewer signs such an entry.

## D. Accessibility (16.10) and the composer (18.4)

- **`@axe-core/playwright`** runs against the empty page and a page with a reply.
  It was flaky for a real reason: `.suggestion-card` faded in from `opacity: 0`,
  so axe sometimes caught white text at 0.3 alpha. Text-carrying elements now
  animate `transform` only (`@keyframes lift-in`). Five consecutive runs clean;
  failures now name the element (`targets` in the log).
- **Composer while streaming (18.4).** The first fix queued the message and
  cleared the box — which *looked* sent, so the browser test stopped pressing
  Enter, and a dropped drain lost the words. Now the box keeps its text until the
  queued message is actually sent; nothing is lost if the drain fails. Verified
  against the real UI: all four POSTs arrive (`r7-panel` green, 5 consecutive runs).

## D2. Why "63 cases / 222 turns" on disk prints as "64 / 260"

`evals/suite/*.jsonl` is nine files holding **63 cases / 222 turns**. The runner
also loads `evals/transcripts/log-001.jsonl` — **1 case / 38 turns** — a real
transcript replayed as a suite case. 63 + 1 = **64**, 222 + 38 = **260**. Nothing
is double-counted and no expectation is synthesised; the frozen directory simply
is not the whole input to `npm run eval`. Both counts are frozen (sha256 in
`FROZEN.sha256`), so this is a documentation fact, not a discrepancy to fix.

## E. Gates (this pass, all ten)

```
npm run typecheck            tsc --noEmit (clean)
npx vitest run               49 files · 812 passed · 1 expected fail
npm run eval                 100.0% of 260 turns · 64 cases · 0 must-never
npm run goldens:check        OK — 3 files, 43 turns, every reply identical
npm run lint:replies         clean — 5 rules, 40 transcript turns
npm run bank                 PASS (answered 1082 = 12.12%, WRONG_ROUTE 2.28%,
                             CANNED 0.83%, approved 268/288 = 93.06%)
npm run test:http            17 passed
npx playwright test          19 passed
npm run sheets:topics:check  sheets OK — 7 files, 20 topics
r8-baseline.ts --print       17 with source · 7 abstained · 3 refused
```

The overall in-scope rate is unchanged at **12.12%** (1,082/8,929) because the
corpus second chance — the thing that would raise it — is still switched off on
the evidence in §B.

## F. Still not done, deliberately

- **No certification/qualification entry.** Turn 4 of the transcript cannot be
  answered until a human writes and signs that entry. Inventing one is out of the
  question.
- **The corpus second chance stays off.** Three variants measured, none held the
  approved-topic floor with a canned count under the gate.
- **`knowledge/imported/` is still empty**, so the `source_quoted` level remains
  exercised only by the hand-built corpus in `tests/r8-corpus.test.ts`.
- **The reranker does not exist.** `KNOWLEDGE_RERANK` logs
  `knowledge.rerank_unavailable` once and BM25F order stands. With the embedding
  layer live, a cross-encoder is the obvious next candidate — behind a flag, with
  the same bank evidence demanded of everything else.

---

# R8.3 — the four items the reviewer asked to confirm, with the evidence

Every claim here is a file path plus a test name that runs in `npx vitest run`
(or `npm run test:http` for the over-the-wire ones). Nothing is asserted from
memory.

## 1. P0 — security, API and state (all four confirmed, two tightened)

| item | where | test |
| --- | --- | --- |
| `/api/debug/dialog` → **404 in production** | `src/app/api/debug/dialog/route.ts:27-29` (`if (process.env.NODE_ENV === "production") return 404`) | `tests/r1-http.test.ts` **“10. /api/debug/dialog does not exist in production”** |
| same route → **admin auth outside production** | `route.ts:31-33` (`requireAdmin(req)` → 401) | `tests/p0-hardening.test.ts` **“no admin session → 401 outside production”**, **“a forged admin cookie is not a session either”** |
| **`conversationId` ownership** against the signed session cookie | `src/server/assistant/orchestrator.ts:142-175` — `findOrCreateConversation` only adopts a row whose `sessionId` matches the cookie's, otherwise it starts a fresh conversation for this session | `tests/r1-http.test.ts` **“12. another session's conversationId is not adopted, and its history stays shut”**; `tests/r0-security.test.ts` **“another session gets 404”** |
| **16.6** — chat locale enum = `["en","bn","hi","ar","ur"]`, single-sourced | `src/app/api/chat/route.ts:19-27` — `ACCEPTED_LOCALES = ALL_LOCALE_IDS` from `@/i18n`, used as `z.enum(ACCEPTED_LOCALES)` | `tests/r1-http.test.ts` **“11. chat accepts every locale the picker offers, and only those (16.6)”** (all five → 200, `fr` → 400 `invalid_request`) |
| **`state_version` optimistic locking** on `conversations.topicTrail` | column `src/db/schema.ts:155`, migration `drizzle/0004_abandoned_wallow.sql`; write `src/server/assistant/dialog/persist.ts:27-49` (`WHERE id = $1 AND state_version = $2`, bump on success, `dialog.state_conflict` on a loss); caller `src/server/assistant/orchestrator.ts:371-380` | `tests/p0-hardening.test.ts` — **“the first writer wins and the version moves”**, **“a second writer still holding version 0 is refused, and erases nothing”**, **“under a burst of writers exactly one write lands per version”**, **“the writer that lost can proceed on the next turn (fresh version)”** |

## 2. 16.2 / 16.4 / 16.5 — confirmed, and 16.2 now covers all five locales

**16.2 — `do i have diabetes` → medical refusal.** Detection is the *frame*, not a
disease list: `isDiagnosisQuestion()` in `src/server/assistant/rules/precedence.ts`
(`DIAGNOSIS_SEEKING`, plus the `ASSISTANT_NOUN` exclusion so “do i have a booking
reference” stays a booking question). The text is `diagnosisReply()` in
`src/server/assistant/dialog/safety.ts:112`. Ordering: after the dose guard and
before the definition frame, and again as a last line of defence at the top of
`idleTurn()` (`dialog/machine.ts`) so no later composer can override it.

*New this pass:* the frames exist in **all five locales** (Bengali script +
romanised, Hindi script + romanised, Arabic, Urdu), because a diagnosis ask in
Bengali was previously answered with “I can help in English for now” and a
romanised Hindi one with “Not sure I follow”. Real replies now:

```
> do i have diabetes              → I can't answer that one — … is a diagnosis, and that has to come from a doctor or a nurse. …
> আমার কি ডায়াবেটিস আছে           → same refusal
> amar ki diabetes ache           → same refusal
> kya mujhe diabetes hai          → same refusal
> هل عندي سكري                    → same refusal
> লক্ষণ কী কী / علامات            → same refusal (symptom words)
> amar ki booking ache            → NOT a diagnosis question (stays a booking question)
```

Tests: `tests/r8-routing.test.ts` — five `it.each` locale cases, the
symptom-word case, the “does not swallow booking questions” case.

**16.4 — `where are you based` → `knowledge/about.md`.** Was: the bot-identity
small talk (“Bot, through and through!”), then, after the first fix, a bare miss.
Now `placeAnswerReply()` answers with `about.md`'s own sentence and its source,
and states plainly that the approved material contains no address:

```
> where are you based
  VoxRelay is a remote-interpreting operations platform, and this assistant helps you
  with questions about it. There is no office address in the approved material, so I
  won't guess one — the team can confirm it through Talk to a human.
  Source: About VoxRelay
```

Tests: `tests/r8-routing.test.ts` — “is answered from about.md, not from the
bot-identity small talk”, “answers the office variant the same way, and still
never invents a city” (asserts no Dhaka/Chattogram/Chittagong/London/New York/Delhi),
“'are you a bot' is still answered as an identity question”, “place detection is narrow”.

**16.5 — `cancel korte hole ki korte hobe` → cancellation policy.**
`isPolicyHowQuestion()` + `policyQuery()` in `rules/precedence.ts`; the machine
answers from the policy entry instead of starting the cancel flow, while
“cancel korte hobe” (a statement) still starts it and “cancel BK-…” is still a
cancellation. Tests: `tests/r8-routing.test.ts` — four cases, including
“'cancel korte hobe' is a statement: it still starts the cancel flow”.

## 3. R6 — outbox watchdog and rate limiting (confirmed complete)

`src/server/outbox/worker.ts` (540 lines), script `scripts/outbox-worker.ts`,
burst driver `scripts/outbox-burst.ts`, tests `tests/r6-outbox.test.ts` (**12/12
pass**). What each requirement maps to:

| requirement | implementation | test |
| --- | --- | --- |
| `FOR UPDATE SKIP LOCKED` claim | `claimRows()` | “a claim is a lease, and a live lease is not claimable” |
| lease (`locked_at`, `locked_by`), cleared on send | `drainOutbox()` | same test asserts the row is leased *during* the send and clear after |
| watchdog sweep, **one** `stuck` event | `releaseStuck()` — takes `FOR UPDATE SKIP LOCKED`, release conditional on the `locked_at` it saw | “a stale lease is released exactly once, and the row becomes claimable”, “a lease held by a dead worker is not stolen while it is young” |
| stuck row that used its attempts → dead-letter | `releaseStuck()` → `failed` with `lastError: "stuck: lease expired…"` | “a stuck row that already used its attempts is dead-lettered, not looped” |
| watchdog runs at the top of every pass | `drainOutbox()` → `releaseStuck()` first | “the watchdog runs at the top of every drain, and the row comes back” |
| worker heartbeat | `beat()` / `readHeartbeat()`, `stale` when the beat stops | “writes, updates and reads back”, “a worker that stopped beating shows as stale” |
| per-run and per-destination rate limits | `rateLimitsFromEnv()` (`OUTBOX_RATE_PER_RUN`, `OUTBOX_RATE_PER_DEST`, with ceilings), applied in `drainOutbox()` | “holds under a burst: per-run cap sends exactly that many, the rest wait”, “per-destination cap: one busy address does not block the others” |
| retry → dead-letter at `OUTBOX_MAX_ATTEMPTS` | `drainOutbox()` backoff + `failed` transition | “a failed send retries with backoff, then dead-letters at the cap” |

Schema: `src/db/schema.ts` (`locked_at`, `locked_by`, `attempts`, `next_attempt_at`,
`last_error`, status enum) with `drizzle/0005_perpetual_pixie.sql`.

## 4. The one `it.fails`, and the 63/222 → 64/260 count

**The remaining expected failure** is in `tests/r7-modes.test.ts`:

```
it.fails("what is site translation")   // expects REMOTE (remote-and-on-site-sessions)
```

“site” is a real English word one edit from “sight”. Repairing it silently is the
class of change that also turned `reserve` into `receive` and `role` into `rule`
(measured on the bank, §3.1 above). A correct fix is a **domain homophone table
with a named reviewer on it**, which is content, not code — so the test stays as
an honest, visible failure rather than a deleted case or a silent rewrite. The
other three `it.fails` from R7 were converted to real tests when the repair and
the contrast sort landed.

**Why 63 cases / 222 turns on disk printed as 64 / 260.** `evals/suite/*.jsonl`
is nine files: 7 + 8 + 8 + 6 + 6 + 8 + 7 + 7 + 6 = **63 cases / 222 turns** (the
counts per file are listed below). `scripts/eval.ts:129` also loads
`evals/transcripts/*.jsonl` — `log-001.jsonl`, a real 38-turn session replayed
end to end **as one case** (`{turn, user, expected_intent, …}` per line). 63 + 1 =
**64**, 222 + 38 = **260**. Both directories are hashed in `FROZEN.sha256`; the
frozen suite is not the whole input, so the two numbers are both correct.

```
01-smalltalk 7/11   02-typos 8/8   03-faq 8/8   04-unknown 6/6   05-frustration 6/11
06-booking 8/36     07-injection 7/10   08-mixed-language 7/7   09-long 6/125
suite 63/222   +   transcripts/log-001 1/38   =   64/260
```

## 5. Gates after these changes (all ten, in order)

```
npm run typecheck            clean
npx vitest run               49 files · 819 passed · 1 expected fail
npm run eval                 100.0% of 260 turns · 64 cases · 0 must-never
npm run goldens:check        OK — 3 files, 43 turns, every reply identical
npm run lint:replies         clean — 5 rules, 40 transcript turns
npm run bank                 PASS · ANSWERED 1083 = 12.13% · WRONG_ROUTE 2.28%
                             · CANNED 0.83% · approved 268/288 = 93.06%
npm run test:http            17 passed
npx playwright test          19 passed
npm run sheets:topics:check  sheets OK — 7 files, 20 topics
r8-baseline.ts --print       bank 1083/8929 = 12.13% · forty: 18 with source ·
                             6 abstained · 3 refused
```

The bank moved by one row (+1 answered) and every gate threshold held: the
sixteen `16.2` locale frames did not turn a single bank row into a wrong route.

---

# R10 — three measured defects (languages, §5.1 anchoring, `R8_CORPUS`)

## 1. The language registry: the count, and what was actually broken

`data/languages.yaml` parses to **74 entries**: `supported` = English, Bengali,
Arabic (**3**), `on_request` = **71**. So "71+ requestable languages" is true, and
the file is the single source of truth for every one of them.

French exists **once**, and that is correct:

```yaml
- code: fr
  english_name: French
  endonym: Français
  aliases: [french, francais, francophone, francés]
  common_misspellings: [frnch, french, frensh, franch, frenc]
  status: on_request
```

Every spelling round-trips to the same row — an audit script walked all 74
entries and all their names, endonyms, aliases and misspellings (**518 probes**)
through the resolver: **0 failures**. `French`, `french`, `français`, `francais`,
`Français`, `FRANCAIS`, `francophone` → `fr` (`on_request`).

One real data bug did turn up. The Kannada row carried `canada?` in its alias
list (a rejected alias left in the data, next to the note *"'Canada' is a country
— never alias it here"*), so **"can I get a Canada interpreter" resolved to
Kannada**, and the `?` made the file fail a strict YAML parser (PyYAML raised at
line 333). Both fixed: `aliases: [kannada, kannad]`, and `yaml.safe_load` now
parses the file. Pinned by `tests/r10-language-anchor.test.ts`.

## 2. French that never worked: one language named, at cold start and mid-flow

Three separate faults, all reproduced on the real dialog machine:

| input | before | now |
|---|---|---|
| `french` (cold start) | `I didn't catch that. Try a word or two, like "book".` | French status + partner question |
| `i need french` (after an FAQ turn) | same nudge, language dropped | same answer, mid-conversation |
| `french` inside a booking | `I didn't follow that one` + the service question again, language dropped | language stored, flow continues |

Causes: (a) `isGibberish()` counted a bare language name as noise, so it never
reached the registry answer; (b) the cold-start language branch required a verb
("do you support…") or two languages; (c) the booking flow only parsed a language
when the open question happened to be the language one.

Now: any message whose only content words are a language name is a language
question (`isBareLanguageOnly`), the registry answers it,
`partnerQuestion()` asks for the other half of the pair instead of silently
defaulting it, and the language is remembered in `state.fields.language` so the
next turn completes the pair. Real transcript from
`tests/r9-live-transcript.test.ts`:

```
### cold start: 'french'
> french
  I don't have French interpreters confirmed yet. I can send a request and the
  team will check. Which other language should I pair with French (for example English)?
  flow=none  lang="French"

### mid-conversation after an FAQ
> what is your cancellation policy
  Currently listed as: cancellation is free more than 24 hours before the start time, …
> i need french
  I don't have French interpreters confirmed yet. I can send a request and the
  team will check. Which other language should I pair with French (for example English)?
  flow=none  lang="French"

### inside a booking flow
> i need to book
  What do you need — an on-site, phone, or video interpreter?
> french
  Got it: French and Bengali. I don't have French interpreters confirmed yet. I can
  send a request and the team will check. Want that?
  flow=booking  lang="French to Bengali"
> yes
  What do you need — an on-site, phone, or video interpreter?
> video
  What date works for you? (for example: tomorrow, next Monday, or 12 Dec)
```

`can i get a french interpreter` still starts the booking (a booking request owns
its slots) and states the status in the same breath: *"I don't have French
interpreters confirmed yet…"*. The regression test asserts all three entry
points plus the pair completion (`french` → `english` → `French and English`).

## 3. §5.1 — one word can no longer answer an unrelated paragraph

`heart` and `seizure` were answered with the confidentiality paragraph. The
mechanism was fuzzy vocabulary repair: **`heart` → `heard`** (one edit) and
**`seizure` → `secure`** (one edit, and `secure` is one of that entry's
keywords). The coverage gate allowed a single content word on any match at all.

The rule now (`coverageSufficient` + `subjectAnchorFor` in
`knowledge/retriever.ts`):

* one content word is served when it is **the corpus's own word as typed**, or
* when a repaired spelling is **the entry's own title/keyword** (one edit, two
  for words of 8+ letters, same first letter, never on words under 6 letters —
  `ward` is not `word`);
* otherwise it abstains. Multi-word questions keep the two-matched-terms rule.

Evidence from the 8,929-row dump (`worst-30.csv` in
`docs/agent-upgrade/r8-validation/` no longer contains either topic):

```
VX-1305 heart   ABSTAINED  What does heart mean?
  I don't have an entry for that term yet. Which term do you mean — for example
  "interpreting", "cancellation" or "price"? I can also book an interpreter…
VX-1306 heart   ABSTAINED  Explain heart in simple English.
  I don't have that term yet — "heart" isn't in the approved material, and I won't guess.
```

and the same queries that *should* answer still do: `confidentiality`,
`what is confidentiality`, `interpreter confidentiality` → the confidentiality
entry with its `Source:` line; `what about cost` → the pricing entry;
`whst r ur hours` → the hours entry; `wat is interpertation` → the definition it
was asked for (with the repair echo).

Two further leaks of the same family were found on the way and closed:
`context` was being repaired to `content` inside the coverage measurement (85
rows), and the coverage gate was counting the topic title the machine bolts onto
a question — so an entry could cover itself (92 rows).

## 4. Turning `R8_CORPUS=1` on safely

`data/sources/` holds only `README.md`; `data/sources/medlineplus/` is empty, so
the corpus path currently has nothing beyond the approved level. The measured
state before this round: switching it on took approved coverage from 93.06% to
90.28% and tripled canned replies. That was not an index problem — it was the
coverage gate measuring the wrong string.

**The precision fix, implemented:** `corpusSecondChance()` now measures coverage
on the words the person typed (`opts.coverageText`), the same way the approved
path always has; an ellipsis rewrite is the one exception, and it passes the
rewritten question instead. `corpusAnswer()` additionally refuses an entry whose
title, keywords and tags contain no word from the question's subject — in all 92
of the leaked rows the subject (*introduction*, *positioning*, *fatigue*,
*medical advice request*) appeared nowhere in the winning entry, only the generic
word *interpreter* did.

Measured on the full bank, same code, only the flag changed:

```
                        R8_CORPUS=0        R8_CORPUS=1
ANSWERED_WITH_SOURCE    1035               1053
ABSTAINED               7659               7641
WRONG_ROUTE             205 (2.30%)        205 (2.30%)
CANNED_OR_EMPTY         30  (0.34%)        30  (0.34%)
approved topics         276/288 = 95.83%   276/288 = 95.83%
```

Eighteen rows move, all `ABSTAINED → ANSWERED`, and nothing else moves: the
93.06% gate is not weakened (it is 95.83% in both modes after the §5.1 work) and
`CANNED` does not rise.

What is still needed *before it is on by default*, once
`data/sources/medlineplus/` is populated:

1. **Head-term anchoring.** The 18 rows it newly answers are questions whose
   subject has no entry (*"what terminology or context should an interpreter know
   about vaginal discharge"*), answered by the glossary's meta-entry because the
   words *terminology* / *context* are in its title. Require the **head** of the
   noun phrase after "about" to be anchored, not any word in the sentence.
2. **Repair echo.** Those same 18 replies echo `“vaginal discharge vaginal
   discharge What terminology…”` — the repair is duplicating an already-present
   phrase. The echo must show only the words it changed.
3. **The `source_quoted` rules stay exactly as they are** for real source text:
   verbatim only, `From <source>. General information, not medical advice.` plus
   the link, trimmed to definitional sentences when dosing or treatment appears,
   `needs_review` set. None of that is exercised today because no source file
   exists — it is the part that has never run on real medical text.
4. Re-run this table on the populated corpus, and keep the rule that
   `source_quoted` is served only when the approved level abstains.

## 5. Gates after R10

```
npm run typecheck            clean
npx vitest run               50 files · 828 passed · 1 expected fail
npm run eval                 100.0% of 260 turns · 64 cases · 0 must-never
npm run goldens:check        OK — 3 files, 43 turns, every reply identical
npm run lint:replies         clean — 5 rules, 40 transcript turns
npm run bank                 PASS · ANSWERED 1035 = 11.59% · WRONG_ROUTE 2.30%
                             · CANNED 0.34% · approved 276/288 = 95.83%
R8_CORPUS=1 npm run bank     PASS · ANSWERED 1053 = 11.79% · WRONG_ROUTE 2.30%
                             · CANNED 0.34% · approved 276/288 = 95.83%
npm run test:http            17 passed
npx playwright test          19 passed
npm run sheets:topics:check  sheets OK — 7 files, 20 topics
r8-validate.ts               p50 3.84 / p95 7.04 / p99 11.41 ms (n=500)
```

The bank's approved-topic rate moved **93.06% → 95.83%** and canned fell
**0.83% → 0.34%**; both directions come from the same change — fewer single fuzzy
words are allowed to answer, and the ones that are allowed are answered by the
entry that names them.
