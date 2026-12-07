# R8 — retrieval-first rebuild

Working report. Section 0 is the baseline; later sections are filled in as the
rebuild lands. Every number here comes from a command in this repo and every
quote is a real reply.

## 0. The baseline (before any R8 code)

`npx tsx scripts/r8-baseline.ts` (source: `evals/reports/bank-gate-2026-12-07.json`, run 2026-12-07T14:55Z)

| | |
|---|---|
| rows in the bank | 8929 |
| answered with a source (in scope) | 1070 |
| abstained | 7543 |
| wrong route | 218 |
| canned or empty | 98 |
| **overall in-scope answer rate** | **11.98%** |
| answered on approved topics only | 93.06% (268/288 rows over 29 topics, 30 entries) |

The 93.06% is the topic-local number the gate has been reporting all along. It
is misleading on its own: it is computed over the 288 rows that the approved
material is supposed to cover. Over the whole bank the assistant answers **about
one row in eight**. That is the number R8 has to move, and it is the number this
report leads with from now on. (The phase brief's reference figure was 11.6%;
today's run measures 11.98% on a slightly different bank dump — same place,
within noise.)

Forty realistic questions, answered today: **16** carry a source, **5** abstain
honestly, **2** are safety refusals, the rest are booking, clarification or
small talk. Full transcripts: `docs/agent-upgrade/r8-baseline.md`.

### Six defects the forty questions expose

These are the concrete things retrieval has to fix. Each is a real reply from
today, not a hypothesis.

**1. The matched heading is pasted into the quoted sentence.**
`how much notice do you need` →
> Currently listed as: standard requests should be submitted 24 hours ahead **(how much notice you need)**, urgent same-day slots …

The parenthetical is the retriever's heading words, not the source's. A quoted
sentence must be the sentence.

**2. A diagnosis question does not reach the medical refusal.**
`do i have diabetes` → "I don't have that information — nothing in the approved
material answers …" while `should i stop my blood pressure tablets` (d20) does
get the refusal. Same class of question, two different routes.

**3. "are the interpreters certified" is answered with a booking question.**
→ "What do you need — an on-site, phone, or video interpreter?" The FAQ has the
answer; the booking branch won.

**4. "where are you based" is answered with "Bot, through and through!"**
A single matched small-talk token beat a factual question.

**5. Romanised policy questions fall into the booking flow.**
`cancel korte hole ki korte hobe` → "বুকিং আইডি কী?" — it asks for a booking ID
instead of the cancellation policy it already holds.

**6. Typos of terms outside the approved material still abstain** (`tubercolusis`,
`diabeties`). Correct today, because there is no imported entry to repair to;
with a source installed the term index (R7 B4) turns these into answered rows —
that is the second half of the coverage problem, and it is content, not routing.

Wrong route (218 rows, 2.44%) and canned/empty (98 rows, 1.10%) are the same
symptom as defects 2–5: the router decides before retrieval, so retrieval never
gets a chance to say "nothing here" or "this one".

## Next

1. Unified corpus store: approved `.md` entries and imported quoted entries in
   one index with a `level` field, so retrieval scores them together and
   precedence is a tiebreak rather than a separate code path.
2. Query understanding: deterministic — stopword strip, Damerau–Levenshtein
   repair against the corpus vocabulary, phonetic fallback, and the echo the
   user sees ("showing results for …").
3. BM25 over the corpus, then top-20 → rerank → 5, local MiniLM behind a flag.
4. Extractive reader: the reply is a contiguous span of the source, never a
   generated sentence. Confidence ladder + 2–3 related buttons.
5. `I didn't follow` only when retrieval returns nothing *and* the message has
   no recognisable term.
6. Unknown queue, 70/30 locked split by sha256, 200-row hand-judge sample, 150
   new multi-turn conversations, Playwright, and a per-metric before/after with
   the 30 worst failures listed.

The baseline command is repeatable: `npx tsx scripts/r8-baseline.ts [--print]`.
Re-running it after each step overwrites `r8-baseline.md`, so the "before" is
checked into git rather than trusted to memory.
