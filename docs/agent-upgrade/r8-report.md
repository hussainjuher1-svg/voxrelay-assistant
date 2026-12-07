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
