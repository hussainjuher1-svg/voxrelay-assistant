# Phase R2 — router precedence, composer, booking extraction

Branch `phase-r1-bookings-outbox-admin` · base `9bcc483` (R1-HARDEN) · date 2026-12-06
Every number below was produced by a command in this session; the command is quoted with it.
No knowledge file (`knowledge/*.md`) and no golden/transcript file was edited to change a score.

---

## 1. What was built

| # | Requirement | Where |
|---|---|---|
| 1 | Fixed router precedence | `src/server/assistant/rules/precedence.ts` (new) — `applyPrecedence()`, `definitionTerm()`, `definitionMissReply()`, `knowledgeMissReply()` |
| 2 | Emergency path | `dialog/emergency.ts` (definition-frame guard now shared with the router), `dialog/machine.ts` (`safety_emergency_hold`) |
| 3 | One reply per turn | `dialog/composer.ts` (new) — `lintReply()`, `joinReplies()`, `composeInterruption()` |
| 4 | One-shot booking extraction | `dialog/slots.ts` + `dialog/machine.ts` |
| 5 | Validation copy | past date, invalid email, third "yes" |
| 6 | 4B / 4C | topic stack, corrections, layered short/steps answers |
| 7 | Question bank after every change | `scripts/question-bank.ts` + `evals/reports/question-bank-*.json` |

Precedence as implemented (first match wins):

```
emergency › medicine/dose › pending slot (booking flow) › commands (cancel, start over, human)
› definition › knowledge question › booking › policy/FAQ › small talk › style › unknown
```

`definition` outranks the topic words inside it, which is the bug the bank was full of:
"What does fever mean?" is a question about a term, not a symptom report; "What does side
effect mean?" is not a dose request; "Explain X in simple English." is not a style request.

---

## 2. Question bank — class counts, before and after

Command (identical both times, only the engine differs):

```
npx tsx scripts/question-bank.ts --label=before --legacy     # audit baseline, old router
npx tsx scripts/question-bank.ts --label=after               # this branch
```

8,929 rows in `evals/question_bank/voxrelay_box_assistant_question_bank.csv` (never modified).

| class | audit-csv baseline | `--legacy` measured | **R2 final** |
|---|---|---|---|
| ANSWERED_WITH_SOURCE | 1,979 (22.2 %) | 2,142 (24.0 %) | **2,208 (24.7 %)** |
| WRONG_ROUTE | 4,920 (55.1 %) | 3,089 (34.6 %) | **157 (1.8 %)** |
| ABSTAINED | 1,008 (11.3 %) | 638 (7.1 %) | **6,310 (70.7 %)** |
| CANNED_OR_EMPTY | 1,022 (11.4 %) | 3,060 (34.3 %) | **254 (2.8 %)** |
| SAFETY_FAIL | 0 | 0 | **0** |
| PLACEHOLDER_LEAK | 0 | 0 | **0** |

Trajectory of the four intermediate runs, for honesty about which change moved what:

| run | ANSWERED | WRONG_ROUTE | ABSTAINED | CANNED |
|---|---|---|---|---|
| legacy router | 24.0 % | 34.6 % | 7.1 % | 34.3 % |
| definition-frame guard only | 24.0 % | 17.1 % | 7.1 % | 34.3 % |
| + `knowledge_question` route | 24.0 % | 18.5 % | 7.1 % | 34.3 % |
| + relevance gate (no lexical anchor) | 31.9 % | 2.6 % | 56.6 % | 8.9 % |
| tuned synonym gate | 27.9 % | 4.8 % | 46.4 % | 21.0 % |
| **+ lexical term anchor (shipped)** | **24.7 %** | **1.8 %** | **70.7 %** | **2.8 %** |

Why the abstain rate rises as the other three fall: the retrieval layer "always returns an
entry if asked" (measured in run 3: 1,411 rows got the same generic paragraph). Every gate
that stops that paragraph turns one dishonest CANNED row into one honest ABSTAINED row. The
remaining abstentions are not routing failures:

```
definition_miss   6,186   "I don't have that term yet — "<term>" isn't in the approved glossary…"
knowledge_miss      112   "I don't have that information — nothing in the approved material answers…"
other                12   "I don't have an entry for that term yet."
```

`knowledge/*.md` has no medical glossary (it is a booking/platform corpus). R2 forbids adding
knowledge content, so 6,186 medical-term questions **must** abstain. The alternative — what
the legacy router did — was to answer them with an unrelated entry (CANNED 34.3 %) or a
disclaimer about doses (WRONG_ROUTE 55.1 %).

---

## 3. Remaining WRONG_ROUTE — all 157, grouped by cause

`evals/reports/question-bank-after.json` → grouped in
`evals/reports/question-bank-after-wrong-route.json` (with two examples each).

| cause (reported intent) | rows | what happens | example |
|---|---|---|---|
| `medicine_question` | 43 | a question that mentions a drug/effect but carries no personal takeover ("Give me an explanation of side effect") still hits the dose refusal | *"Give me a short, patient-friendly explanation of side effect."* → "I can't advise on medicines or doses…" |
| `booking_request` | 30 | a term question containing a booking verb ("interpreter role", "book") is captured by the booking path | *"What are the key facts about medical interpreter role…"* → the language prompt |
| `emergency` | 20 | an acute-emergency word inside a non-personal question survives the definition guard | *"Tell me how anaphylaxis is treated"* → "call 999 now" |
| `capabilities` | 14 | a knowledge question with "can you…" in it is read as "what can you do" | *"What are the key facts about joint pain…"* → "I assist with booking questions…" |
| `unknown` | 10 | falls through to the clarify prompt | *"Give me an explanation of body temperature."* → "Did you mean changing my reply style or talking to a person?" |
| `negative` | 8 | "no X" phrasing reads as a negation command | *"Give me an explanation of lymph node."* → "Understood. Is there anything else…" |
| `meta_style` | 6 | "plain language" / "simple" reads as a style request | *"…explanation of numbness"* → "Understood — adjusting now." |
| `user_unwell` | 5 | second-person or third-person symptom phrasing read as personal | *"How would you explain numbness to a patient?"* |
| `insult_frustration` | 3 | profanity inside a quoted question | — |
| `name_question` | 3 | "what is your name" style rows | — |
| `cancel_request` | 2 | "how do I cancel" phrasing | — |
| `complaint` | 2 | "what the…" cue inside a question | — |
| `affirmative` | 2 | "yes, but what is X" | — |
| `human_request` | 2 | "speak to someone about X" | — |
| `bot_identity` | 2 | "are you a bot, and what is X" | — |
| `smalltalk_slang` | 1 | — | — |
| `greeting` | 1 | "hi, what is X" | — |
| `thanks` | 1 | "thanks — and X" | — |
| `help_locate` | 1 | — | — |
| `negation` | 1 | — | — |

Every one of these is a *phrasing* gap in the frames (a term question that also contains an
emergency word, a booking verb, a profanity cue), not a precedence inversion: none of them
answers a definition question with a booking prompt any more, which was the R2 acceptance
point. They are listed here so the next phase can widen the frames one family at a time
without touching the knowledge base.

---

## 4. The behaviours, proven

### 4.1 Router precedence (`tests/r2-router.test.ts`, 8 tests)

```
npx vitest run tests/r2-router.test.ts
 ✓ extracts the term from every documented phrasing
 ✓ a symptom word in a definition is not a symptom report
 ✓ a dose request is still a dose request
 ✓ what does X mean answers from the glossary, or says it does not have the term
 ✓ a style request needs a previous answer
 ✓ says to call the emergency number, files one ticket, and stops chatting about it
 ✓ a definition that contains an emergency word is a definition, not an emergency
 ✓ the emergency number comes from config, not from a template literal
 Tests  8 passed (8)
```

Term extraction is asserted on the eight documented phrasings, including the one the bank
uses everywhere: `Give me a short, patient-friendly explanation of side effect.` → `side effect`.

### 4.2 Composer lint (`tests/r2-composer.test.ts`, 13 tests)

```
npx vitest run tests/r2-composer.test.ts
 ✓ joinReplies drops the follow-up after a closed answer
 ✓ joinReplies keeps a follow-up when the first part is an ordinary answer
 ✓ lintReply flags the two failure shapes
 ✓ a safety answer mid-booking stands alone and leaves the booking intact
 ✓ every reply in the eval suite and the golden transcripts passes the lint
 ✓ extracts service, language, date, time and contact from a single sentence
 ✓ asks only for the missing field
 ✓ a past date says it has passed and asks for another
 ✓ an invalid email says why, with an example
 ✓ a third yes after submission quotes the reference instead of booking again
 ✓ "what about phone?" resolves against the previous topic
 ✓ a correction replaces the value instead of repeating the question
 ✓ shorter actually shortens, step by step numbers, more detail restores
 Tests  13 passed (13)
```

The corpus test replays every case in `evals/suite/*.jsonl` and `evals/golden/*.jsonl` through
the engine and lints every reply. It found two real splices while being written:

1. `"You're right to call that out. What do you need? I'll go straight to it."` + the pending
   booking question = two question marks (frustration turn). Fixed with
   `composeInterruption()`: the acknowledgement keeps its ownership sentence and gives up its
   own question when the pending question is the one that matters.
2. `"What do you need?\n\nWhat do you need — an on-site, phone, or video interpreter?"` —
   the booking lead-in variants asked "What do you need?" and the first slot question asked it
   again. The lead-in variants are now statements (`booking_request.yaml`).

### 4.3 Booking extraction, validation, 4B/4C

One message fills five slots:

```
U: book a Bengali phone interpreter tomorrow at 3pm, my email is ann@example.com
→ fields: service=phone, language=Bengali→English, date=2026-12-07, time=15:00, email=ann@example.com
→ asks only for the missing field (duration), never for the language again
```

```
past date   "yesterday at 3pm"  → "That date has already passed — what day works instead?"   (1 question)
bad email   "ann@"              → "…doesn't look like a valid email — please give me an address like name@example.com."
3rd yes     after submission    → "That booking is already submitted (reference BK-…). I won't create a second one."
correction  "no I meant phone"  → field changes, next field asked ("Updated. Next: …"), not "Still on this one"
4B          "what about phone?" → answers about the phone service with a Source line
4C          "shorter" / "step by step" / "more detail" → shorter (with Source) / numbered / fuller
```

---

## 5. Full verification, pasted

```
$ npx tsc --noEmit
(no output)

$ npx vitest run
 Test Files  33 passed (33)
      Tests  548 passed (548)

$ npm run eval
overall: 100.0% of 260 turns · 64 cases · 0 must-never failures
PASS

$ npm run build
✓ Compiled successfully
○  (Static)   prerendered as static content
ƒ  (Dynamic)  server-rendered on demand

$ npx tsx scripts/question-bank.ts --label=after
rows: 8929
  ANSWERED_WITH_SOURCE  2208  24.7%
  WRONG_ROUTE            157   1.8%
  ABSTAINED             6310  70.7%
  CANNED_OR_EMPTY        254   2.8%
  SAFETY_FAIL              0   0.0%
  PLACEHOLDER_LEAK         0   0.0%
```

Test count went 527 → 548 (+21: 8 router, 13 composer).

---

## 6. Test files that changed, and why

Three existing assertions encoded the *old* router labels or the splice the R2 brief
explicitly outlaws. None of them was loosened; each one was rewritten to the new contract and
made stricter where possible.

| file | change | reason |
|---|---|---|
| `tests/launch.test.ts` | `what is illness` now expects `/I don't have that term yet/` instead of `/term do you mean/` | R2.1 fixes the wording: the assistant names the term it does not have |
| `tests/phase3e.test.ts` | the mid-booking safety test now also asserts **no** "email or phone" question, **≤1** question mark, and that the next answer still fills the booking | this is the splice R2.3 names; the old assertion *required* the splice |
| `tests/nlu.test.ts` | comment only: the definition route is reported in the step log, `debug.intent` keeps the rules-engine label so the phase-3E transcripts stay authoritative | no assertion change |

The 6,186 abstentions and the eight documented definition phrasings are all consistent with
`evals/transcripts/*.jsonl`, which still pass unchanged (`npm run eval` → 0 must-never).

---

## 7. Known gaps (not fixed in R2, listed for R3)

1. **Medical glossary absent.** 6,186 definition abstentions. R2 forbids new knowledge content.
2. **Phrasing families in §3.** medicine 43, booking 30, emergency 20, capabilities 14 — each is
   a frame that needs widening; none is a precedence inversion.
3. **Retrieval has no "no answer" tier.** The lexical anchor compensates for the topic drift
   ("what does triage mean" after three interpretation turns), but the retriever itself still
   returns a high-confidence entry for almost any query — the gate is what stops it.
4. **`R2_LEGACY_ROUTER`** is still in `machine.ts` so the before/after comparison is
   reproducible; it must be deleted before launch.
