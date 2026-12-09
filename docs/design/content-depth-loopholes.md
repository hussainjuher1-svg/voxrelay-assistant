# Content & depth loopholes — complete inventory

Written 2026-12-08 against commit `61de84e` + the working tree.
Every number below was produced by running the code in this checkout, not read
off a doc. Commands are given so you can re-run them.

This is the unfiltered list of **everything between this bot and a deep,
structured, multi-point answer**. It is long on purpose: you asked for no
filtering, and the honest finding is that the ceiling is not one limit but five
stacked ones — corpus size, retrieval gate, answer shape, engine, and review
labour — and fixing only one of them moves nothing.

---

## 0. The five stack layers (read this first)

| # | Layer | What it does | Where | Effect on depth |
|---|---|---|---|---|
| 1 | **Corpus size** | 30 approved entries, 1,246 words total, median answer 44 words | `knowledge/*.md`, `src/server/assistant/knowledge/loader.ts` | Nothing deep can be answered; 86% of the question bank has no entry |
| 2 | **Retrieval gate** | abstain unless ≥50% of the question's content words are covered AND ≥2 distinct terms match | `knowledge/answer.ts:98-127` | Correctly refuses to guess, and therefore refuses 7,661 of 8,929 bank rows |
| 3 | **Answer shape** | one approved paragraph (median 44 words), or a ≤2-sentence contiguous span | `knowledge/corpus.ts:811-835`, `loader.ts:225` | Even a perfect source can only produce a paragraph, never a structured answer |
| 4 | **Engine** | `LLM_PROVIDER=auto` → `RulesProvider`: no generation, only template selection | `src/server/assistant/providers/index.ts:38-72` | No synthesis, no multi-point composition, no summarisation across sources |
| 5 | **Review labour** | 989 review-sheet rows are `[NEEDS EXPERT]` placeholders; 30 entries are `approvedByBootstrap` | `knowledge/review-sheets/*.csv`, `loader.ts:387` | The import path exists, but nothing imported can be promoted to approved without a named reviewer |

The single highest-leverage change is **layer 1** (add a real corpus). Layers 2
and 3 then need to loosen in *measured* steps, because right now they are the
only thing keeping the bot from answering with the wrong paragraph.

---

## 1. The 20 empty topics — `data/topics.yaml`

Registry totals, read from `src/server/assistant/topics/registry.ts`
(`loadTopics()`): **9 groups · 36 topics · 16 `has_content` · 14 `draft_only` · 6 `none`**.
`data/topics.yaml` is 301 lines; `grep -c` gives 16 / 14 / 6 for the three
statuses, which matches.

### 14 `draft_only` — a review-sheet row exists, but it is a `[NEEDS EXPERT]` skeleton

| id | label | group | `entry_ids` | `draft_rows` |
|---|---|---|---|---|
| `note-taking` | Note-taking | Core skills | 0 | 1 |
| `memory-listening` | Memory and listening | Core skills | 0 | 2 |
| `speed-pauses` | Speed and pauses | Core skills | 0 | 3 |
| `procedures` | Procedures | Medical terminology | 0 | 2 |
| `boundaries` | Boundaries and scope | Ethics and conduct | 0 | 2 |
| `unknown-term` | Unknown term | Hard moments | 0 | 1 |
| `long-fast-speaker` | Long or fast speaker | Hard moments | 0 | 1 |
| `angry-emotional` | Angry or upset | Hard moments | 0 | 2 |
| `side-conversations` | Side conversations | Hard moments | 0 | 1 |
| `pre-session-briefing` | Pre-session briefing | Preparation | 0 | 1 |
| `assignment-checklist` | Assignment checklist | Preparation | 0 | 1 |
| `positioning` | Positioning and turn-taking | Preparation | 0 | 2 |
| `register-idioms` | Register and idioms | Culture and language | 0 | 4 |
| `debriefing` | Debriefing | Wellbeing and career | 0 | 2 |

### 6 `none` — nothing anywhere, not even a placeholder row

| id | label | group |
|---|---|---|
| `chunking` | Chunking and summarizing | Core skills |
| `anatomy` | Anatomy | Medical terminology |
| `bad-news` | Bad news | Hard moments |
| `culturally-sensitive` | Culturally sensitive | Culture and language |
| `stress-trauma` | Stress and trauma | Wellbeing and career |
| `certification` | Certification and career | Wellbeing and career |

**Whole groups with zero content:** Core skills (0/4), Hard moments (0/5),
Preparation (0/3), Culture and language (0/2), Wellbeing and career (0/3).
That is 5 of 9 groups — every group that is about *being an interpreter* rather
than *using VoxRelay*. The bot can explain itself and its booking flow; it
cannot say one word about the craft.

Two rows contain a word that describes the gap exactly and makes it hard to
forget: a topic id `chunking` exists, and chunking is one of the things the
bot cannot do to an answer.

---

## 2. Importing real MedlinePlus XML — exact format, right now

You asked what is needed **today** to import. The mechanism is complete and
tested; the input is a file you have to place, because the sandbox (and CI) have
no network at import time.

### The folder

```
data/sources/medlineplus-health-topics/        <- folder name becomes the source id
├── LICENCE.md                                <- mandatory, exactly these three lines
└── mplus_topics_2026-12-05.xml               <- one or more *.xml, ~29 MB
```

`data/sources/` **does not exist in the worktree at all** right now
(`ls data/sources` → nothing; not tracked, not ignored, just absent). So step 1
is `mkdir -p data/sources/medlineplus-health-topics/`.

### `LICENCE.md` — parsed, not interpreted

`readLicence()` (`scripts/import-source.ts:61-80`) demands three fields:

```
licence: Public domain (NLM) — topic summaries
verbatim-reuse: allowed
attribution: Source: MedlinePlus, National Library of Medicine.
```

- the *literal* string `verbatim-reuse: allowed` is required; `no`, `display-only`,
  or anything else refuses the folder;
- a missing `attribution:` refuses the folder;
- no `LICENCE.md` at all refuses the folder.

### The XML — what the parser actually reads

`parseMedlinePlus()` (`scripts/import-source.ts:120-160`) takes per record:

```xml
<health-topic language="en">
  <title>Tuberculosis</title>
  <also-called>TB</also-called>
  <also-called>Consumption</also-called>
  <full-summary>Markup and prose, taken verbatim…</full-summary>
  <url>https://medlineplus.gov/tuberculosis.html</url>
</health-topic>
```

- records are found with `/<health-topic\b[\s\S]*?<\/health-topic>/g`;
- language may be an attribute **or** a `<language>` child; anything not
  `en|eng|english` is skipped (the same file ships Spanish);
- a record without `<title>` or `<full-summary>` is skipped;
- **no DTD validation** — the `.dtd` that ships with the file is not read;
- if zero records are found the folder is refused rather than writing an empty
  import.

### Then run

```bash
mkdir -p data/sources/medlineplus-health-topics
# put LICENCE.md + the xml there
npx tsx scripts/import-source.ts --dry     # licence check only, no writes
npx tsx scripts/import-source.ts           # writes knowledge/imported/medlineplus-health-topics.json
```

`knowledge/imported/` currently holds **only `.gitkeep`** — 0 imported entries,
0 source-quoted terms in the index. That is the whole of the "medical terms"
capability the hero advertises: the code path, none of the data.

### What will still be true after a successful import

1. **Every entry lands as `source_quoted`, never `expert_approved`**
   (`scripts/import-source.ts:190`, and the manifest says so explicitly). The
   precedence rule in `knowledgeReply()` serves approved first, quoted only when
   approved misses.
2. **Any summary containing dosing/treatment language is truncated to its
   definitional opening** by `definitionalOnly()` (`import-source.ts:97-110`) and
   flagged `needsReview`. `TREATMENT` matches `dose|mg|prescri*|treat*|cure|therapy|surgery|antibiotic*`,
   so a large share of clinical topics will be trimmed at ingest.
3. **The longest thing a quoted answer can be is `display`** — the first two
   sentences, by construction, for every trimmed topic.
4. **Translations stay empty.** Term cards show "Translation: not reviewed yet"
   until a human fills them; nothing is machine-translated.
5. **The importer is not in the seed path.** `npm run db:seed` reads
   `sources/source-registry.json`, which lists 11 *placeholder* entries pointing
   at `src/db/seed-docs/*.md`. A MedlinePlus import writes `knowledge/imported/`,
   which is the *file* corpus, not the DB seed. Two separate corpora exist and
   only one of them has data.

`source-registry.json`: 11 entries, every one `"license": "placeholder — not policy"`,
every one pointing at a `src/db/seed-docs/*.md` sample.

---

## 3. Every rule that caps or truncates an answer

Ordered by how much depth each one removes. File + line for each.

### 3.1 Retrieval abstains (the biggest cap: 7,661 of 8,929 rows)

| Rule | Value | Location |
|---|---|---|
| Minimum query coverage | **50%** of content words (`MIN_OVERLAP = 0.5`) | `knowledge/answer.ts:98` |
| Minimum matched terms for a multi-word question | **2** | `knowledge/answer.ts:126` |
| One-word questions need the word to be the entry's own (`anchored`) | — | `knowledge/answer.ts:118-124` |
| Tier gate | `tier === "low"` → abstain | `knowledge/answer.ts:158` |
| Same gate re-applied on every tool route | all except `continue_answer`, `ellipsis` | `dialog/machine.ts:4155-4178` |
| Corpus second chance | **off** unless `R8_CORPUS=1` | `knowledge/answer.ts:431` |
| Ambiguity question | **off** unless `R8_ASK_AMBIGUOUS=1` | `knowledge/answer.ts:439` |
| Corpus evidence gate | ≥2 matched terms **or** exact phrase **or** semantic ≥ threshold, **plus** an anchored non-generic subject term | `knowledge/corpus.ts:891-930` |

Measured consequence (bank gate, `evals/reports/bank-gate-2026-12-08.json`):
`ABSTAINED 7661`, `ANSWERED_WITH_SOURCE 1017`, `WRONG_ROUTE 204`,
`CANNED_OR_EMPTY 47` out of 8,929. **86% abstain.** The gate is not wrong —
turn it off and the same run produces the boilerplate it was built to stop —
but it means depth is capped by coverage, not by phrasing.

### 3.2 Answer-shape caps (what a *successful* answer may look like)

| Rule | Value | Location |
|---|---|---|
| ~~Approved answer = one paragraph~~ **LIFTED** | `flattenBlock()` keeps the authored layout in `KbEntry.structured` and derives the paragraph from it; a depth-cued question gets the structured form | `knowledge/loader.ts` |
| `[TODO …]` sentences deleted from answers | regex strip | `knowledge/loader.ts:228-230` |
| Corpus span = **1–3 sentences**, and the slice uses `Math.min(maxSentences, 2)` | **2 sentences in practice** | `knowledge/corpus.ts:811-835` |
| Imported text = **first 2 sentences** when treatment words appear | `definitionalOnly` breaks at `kept.length >= 2` | `scripts/import-source.ts:97-110` |
| Contrast answers compressed to **one sentence per side** (`gist()`) | `answer.ts:289-293` | |
| "difference between X and Y": each side capped at **40 characters** | `answer.ts:252` | |
| Alternatives listed in debug | **3** | `knowledge/retriever.ts:348-356` |
| Corpus retrieval candidates | **5** | `knowledge/corpus.ts:871` |

The median approved answer is **44 words**; the longest is **62**; the shortest
is **16** ("Sight translation").

### 3.2a What was lifted, and what deliberately was not (2026-12-08)

**Lifted.** A knowledge entry may now keep its own layout. `loader.ts` keeps the
authored block verbatim in `KbEntry.structured`, and `answer.ts` serves it when
the question carries a depth cue ("what happens during…", "explain…", "walk me
through…") *and* the entry has structure. `services#what-a-session-covers` now
answers with six sub-points instead of one run-on paragraph.

The flattening still exists, and is better than it was: consecutive list items
join as prose with commas and a full stop ("intake, history taking, examination,
consent, orders and instructions, and discharge."). Before, they were joined with
bare spaces, which read as a fault: "These six terms come up in almost every
visit intake the first collection of history".

**Why the reformat is safe, measured rather than assumed.** Changing a knowledge
block changes the BM25 index, so "I only reformatted it" is not a safety
argument. The reformat shipped only after a token-multiset comparison proved it
additive-zero: `Sessions cover these, in a hospital communication flow:` +
six bullets produces **exactly the same token counts** as the original sentence
it replaced. `dl`, `df` and every idf are therefore unchanged, and routing cannot
move. That check is the acceptance test for any future reformat.

**Deliberately not lifted.**

| entry | why it stays a paragraph |
|---|---|
| `how-to-book#booking-an-interpreter-in-five-steps` | It is a **dialog-composed** answer: the reply ends "Want me to start a booking for you? Just say yes." and the next turn books it. Numbering it would fork the scripted path, and `evals/golden/booking-happy-path.jsonl` turn 2 pins it byte-for-byte. Making it structured broke exactly that turn. |
| contrast answers (`gist()`, the 40-char sides) | A two-sided definition is one idea. Bulleting it makes it longer, not deeper. |
| `corpus.ts` span `Math.min(maxSentences, 2)` | Deliberate: the corpus is quoted evidence inside a different answer shape. |

**The honest limit.** Structure is now possible; there is still only *one*
entry in the whole knowledge base that has any (the session list). The ceiling
was two things — a formatter that destroyed layout, and a corpus of 44-word
paragraphs that had no layout to keep. The formatter is fixed; the second half is
a content problem, and §2 / §6 are the answer to it.

### 3.3 Dialog / turn caps

| Rule | Value | Location |
|---|---|---|
| Agent steps per turn | **6** (`dialog.maxSteps`) | `config.ts:203`, enforced `machine.ts:3394` |
| User message length | **1,000 characters** | `config.ts:28`, `orchestrator.ts:132`, `api/chat/route.ts:26`, `chat.tsx:1232` |
| Turn budget before the user sees a timeout | **20 s** (`TURN_TIMEOUT_MS`) | `config.ts:76` |
| Replies per conversation | **80** (`MAX_TURNS`) | `config.ts:78` |
| Memory: verbatim turns | **4**; summary every **4** | `config.ts:30-33` |
| Evidence packing budget | 3,500 tokens (declared, and **unused by the rules path**) | `config.ts:44` |
| Quick replies attached to a reply | small fixed sets (2–3), never more | e.g. `machine.ts:1101`, `1948` |

Only the *last* turn's assistant message carries quick replies, which is
correct by the brief, but it also means a deep answer cannot fan out into
follow-up branches the user can see.

### 3.4 The engine cap — the one that matters most

`src/server/assistant/providers/index.ts:38-72`: with the default
`LLM_PROVIDER=auto` and no `LLM_API_KEY`, the provider is `RulesProvider`
(`providers/llm/rules.ts`). It does not generate; it selects a prepared reply and
assembles it. Concretely:

- **no cross-entry synthesis** — two entries can only be joined by the
  hand-written `distinctionReply()` path, and only for "X vs Y" questions;
- **no summarisation** — the corpus reader quotes a span rather than reading a
  document and writing an explanation of it;
- **no multi-point composition** — nothing in the pipeline can produce "first…
  second… third…" from source material, because nothing composes;
- **no question decomposition** — a compound question ("what does X mean and how
  do I explain it to a Bengali patient in a hurry") is one retrieval query with
  one gate.

The hero now prints "Deterministic engine" instead of "Sample content", which is
honest, but note what it is promising: a *deterministic* engine is a *bounded*
engine. Depth past the corpus is not a tuning problem, it is a different
architecture (`LLM_PROVIDER=openai-compatible` + key), and the repo already has
the adapter written and gated behind explicit opt-in.

### 3.5 Prompt-side caps in the real adapters (only active when one is enabled)

`providers/llm/openai-compatible.ts` / `anthropic.ts` exist, and
`config.ts:44` declares a 3,500-token evidence budget with `expansionMaxQueries: 3`,
`ftsLimit: 40`, `vectorLimit: 40`, `fusedLimit: 20`, `rerankTopK: 8`. Those are
the only places where a *long* context could enter the model, and **none of them
are on the rules path** — they are configuration for a pipeline that is not the
default. `EMBEDDING_PROVIDER=auto` with no key resolves to `MockEmbeddingProvider`
(`providers/index.ts:80-95`), so semantic search is a deterministic hash stub,
not vectors.

---

## 4. Top 20 unanswered topics

Source: `evals/reports/bank-gate-latest.csv` — 8,929 rows, 995 distinct topics,
**7,708 rows** are `ABSTAINED` or `CANNED_OR_EMPTY`. Counts are rows per topic
(≈13–14 phrasings per topic in the bank).

| # | rows | topic | category |
|---|---|---|---|
| 1 | 14 | adverse reaction | Medical terminology |
| 2 | 14 | vital signs | Medical terminology |
| 3 | 14 | oxygen saturation | Medical terminology |
| 4 | 14 | thyroid gland | Anatomy and body systems |
| 5 | 13 | hypertension | Medical terminology |
| 6 | 13 | hypotension | Medical terminology |
| 7 | 13 | dyspnea | Medical terminology |
| 8 | 13 | edema | Medical terminology |
| 9 | 13 | contraindication | Medical terminology |
| 10 | 13 | prognosis | Medical terminology |
| 11 | 13 | screening | Medical terminology |
| 12 | 13 | anemia | Medical terminology |
| 13 | 13 | biopsy | Medical terminology |
| 14 | 13 | informed consent | Medical terminology |
| 15 | 13 | asthma | Medical terminology |
| 16 | 13 | pneumonia | Medical terminology |
| 17 | 13 | migraine | Medical terminology |
| 18 | 13 | sepsis | Medical terminology |
| 19 | 13 | cerebellum | Anatomy and body systems |
| 20 | 13 | artery | Anatomy and body systems |

(The list is effectively a tie at 13–14 rows; a different sort key gives a
different order but the same population: **clinical vocabulary and anatomy**.
`evals/reports/` has no `worst-30.csv` — the only one in the repo is
`docs/agent-upgrade/r8-validation/worst-30.csv`, 30 rows, all `CANNED_OR_EMPTY`,
dominated by 6 topics: `medical advice request` (6), `patient belongings` (6),
`definition vs advice` (6), `visiting hours` (5), `home health visit` (1) and
one row each for the six interpreting-mode topics. There is **no
`unknown_queue/` directory** in this checkout.)

**What this list means.** Every one of those 20 words is a MedlinePlus health
topic or an anatomy term. The bank is asking the bot for exactly the material
`data/sources/medlineplus/` is supposed to hold, and the folder is empty. The
gap is data, and it is one file wide.

---

## 5. Scope note — what I did *not* change

Everything above is diagnosis only. Per the UI-3 brief I did not touch
`machine.ts`, `knowledge/*`, `config.ts`, the topic registry or any answer path.
The only engine-adjacent edit in this pass is the hero reading two *facts*
(`allLanguages().length`, `getLLMProvider().name`) to print an honest strip;
it reads those modules and mutates nothing.

## 6. What I would fix, in order, and what each buys

1. **Place the MedlinePlus XML** (§2). One file → ~1,000 quoted terms → the 20
   topics above stop abstaining. Nothing else moves.
2. **Make the answer shape structure-preserving** — keep paragraph breaks in
   `loader.ts:225` and let the renderer mark lists (`knowledge/*.md` already has
   `##` sections and bullets; the loader flattens them). This is depth *within*
   the current corpus and it is a ~10-line change, but it is an answer-path
   change, so it needs your sign-off and a re-run of the bank gate.
3. **Raise the corpus span cap from 2 to 3 sentences and measure.** Requires
   `R8_CORPUS=1`, which is currently off because it measured badly (93.06% →
   90.28% approved-topic rate, canned count tripled). Do not raise the cap until
   the retrieval gate is stronger.
4. **Enable a real provider for synthesis** (`LLM_PROVIDER=openai-compatible`
   + key) — this is the only path to genuine multi-point depth. It also changes
   the safety story, so it is a separate decision with its own evals.
5. **Promote `source_quoted` → `expert_approved`** — needs a named reviewer; 989
   rows wait in `knowledge/review-sheets/sheet-01…05.csv`.
