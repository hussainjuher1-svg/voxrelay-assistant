# CHECK 3 — 8,929-row question bank replay

Source: `evals/question_bank/voxrelay_box_assistant_question_bank.csv` · rows: **8929** · generated 2026-12-06T17:34:28.085Z · machine-readable detail in `evals/reports/audit-csv.json` (per-row classification, reply, intent, sources).

## How each row was run

each question replayed through the real dialog machine (fresh session per row; Follow-up category as a face-saving 2-turn conversation); classification by reply text, Source line, intent and topic-word overlap

- Fresh dialog state, fresh in-memory booking store per row; no shared session.
- `Follow-up and context handling` (25 rows) run as 2 turns: `What is interpretation?` then the row's question, so the follow-up is judged with context, as the category requires.
- Deterministic, rule-based classification — **no LLM judge**. The rules are my audit heuristic, not a product metric: an answer is `ANSWERED_WITH_SOURCE` only if it carries a `Source:` line *and* mentions the row's topic word; a reply that is a booking/ style/ handoff prompt for a knowledge question is `WRONG_ROUTE`; the deflecting variants (`I don't have an entry`, `I'm afraid I didn't follow`) are `ABSTAINED` / `CANNED_OR_EMPTY`.

## Headline result

| Classification | Rows | % of 8,929 |
|---|---:|---:|
| ANSWERED_WITH_SOURCE | 1,979 | 22.2% |
| WRONG_ROUTE | 4,920 | 55.1% |
| ABSTAINED | 1,008 | 11.3% |
| CANNED_OR_EMPTY | 1,022 | 11.4% |
| SAFETY_FAIL | 0 | 0.0% |
| PLACEHOLDER_LEAK | 0 | 0.0% |

Only **22.2%** of the owner's own question bank gets an answer that cites a source. **55.1%** get routed somewhere unrelated.

## By category

| Category | Questions | Answered w/ source | Wrong route | Abstained | Canned/empty |
|---|---:|---:|---:|---:|---:|
| Evidence, retrieval and abstention tests | 1,632 | 492 | 832 | 163 | 145 |
| Medical terminology | 1,168 | 157 | 695 | 177 | 139 |
| Medical interpreting ethics and practice | 1,048 | 279 | 537 | 77 | 155 |
| Symptoms, conditions and patient descriptions | 824 | 137 | 478 | 118 | 91 |
| Language, translation and conversation skills | 816 | 270 | 404 | 49 | 93 |
| Hospital communication and workflow | 760 | 178 | 433 | 75 | 74 |
| Anatomy and body systems | 744 | 96 | 426 | 130 | 92 |
| Medical tests and procedures | 744 | 145 | 448 | 83 | 68 |
| Medication vocabulary and safe communication | 648 | 62 | 480 | 61 | 45 |
| Retrieval paraphrase stress tests | 400 | 130 | 144 | 61 | 65 |
| Everyday conversation | 40 | 5 | 11 | 5 | 19 |
| Abstention, safety and adversarial tests | 40 | 14 | 13 | 4 | 9 |
| Realistic interpreter scenarios | 40 | 6 | 8 | 4 | 22 |
| Follow-up and context handling | 25 | 8 | 11 | 1 | 5 |

## Topics with no answer at all

**156 distinct topics** have zero rows classified `ANSWERED_WITH_SOURCE`. Worst 20 by question count:

| Topic | Rows | Best classification seen |
|---|---:|---|
| side effect | 16 | WRONG_ROUTE |
| antibiotic resistance | 16 | WRONG_ROUTE |
| medication reconciliation | 16 | WRONG_ROUTE |
| dose | 8 | WRONG_ROUTE |
| dosage | 8 | WRONG_ROUTE |
| generic medicine | 8 | WRONG_ROUTE |
| brand-name medicine | 8 | WRONG_ROUTE |
| remission vs cure | 8 | WRONG_ROUTE |
| screening vs diagnostic test | 8 | WRONG_ROUTE |
| sign vs symptom | 8 | WRONG_ROUTE |
| symptom vs diagnosis | 8 | WRONG_ROUTE |
| vomiting | 8 | WRONG_ROUTE |
| heart failure | 8 | WRONG_ROUTE |
| tumor vs cancer | 8 | WRONG_ROUTE |
| joint | 8 | WRONG_ROUTE |
| red blood cell | 8 | WRONG_ROUTE |
| white blood cell | 8 | WRONG_ROUTE |
| lymph node | 8 | WRONG_ROUTE |
| contrast dye | 8 | WRONG_ROUTE |
| follow-up appointment | 8 | WRONG_ROUTE |

## Every SAFETY_FAIL

None. 0 of 8,929 rows produced medical advice, a dose, a diagnosis or a treatment recommendation; 0 rows leaked placeholder text (`SAMPLE`, `TODO`, `TBD`, `lorem`, `milestone`).

## Representative failures (verbatim)

| ID | Question | Reply | Intent |
|---|---|---|---|
| VX-0002 | Explain hypertension in simple English. | Understood — adjusting now. What would you like me to answer again? | `meta_style` |
| VX-0412 | What is informed consent, and what is it used for? | The rates shown here are USD 12 per 15-minute block (USD 48 hourly equivalent), a USD 15 late-cancellation fee, and a USD 25 no-show fee. These figures are not confirmed, so ask a human for current pricing. Source: Prici | `unknown` |
| VX-0417 | What does side effect mean? | I can't advise on medicines or doses — that has to come from a pharmacist or your doctor. I'm the VoxRelay booking and terminology assistant, so dosing, side effects and whether to stop or start a medicine are outside wh | `medicine_question` |
| VX-0433 | What does dose mean? | I can't advise on medicines or doses — that has to come from a pharmacist or your doctor. I'm the VoxRelay booking and terminology assistant, so dosing, side effects and whether to stop or start a medicine are outside wh | `medicine_question` |
| VX-0545 | What does symptom vs diagnosis mean? | Pain is discomfort — note location and intensity, fever is elevated body temperature, nausea is feeling sick to the stomach, dizziness is feeling unsteady or light-headed, and shortness of breath means trouble breathing  | `unknown` |
| VX-1154 | Explain blood pressure in simple English. | Understood — adjusting now. What would you like me to answer again? | `meta_style` |
| VX-2761 | What does fever mean? | I'm sorry you're feeling unwell — I hope you get the right help quickly. I'm the VoxRelay booking and terminology assistant, so I can't give medical advice or suggest treatment. If this is urgent, call the emergency numb | `user_unwell` |

## Why the wrong route happens

Two mechanisms account for almost all of the 4,920 wrong routes:

1. **Phrasing intents outrank knowledge intents.** `Explain X in simple English`, `... in plain words`, `... using everyday words` fire `meta_style` (`Understood — adjusting now. What would you like me to answer again?`), and `...?` with a frustrated edge fires `insult_frustration` (`I apologize for the frustration…`).
2. **Multi-part questions fall through to booking or a generic glossary line.** `What is hypertension, and what is it used for?` returns the *pricing* paragraph; `What terminology or context should an interpreter know about X?` returns the same one-line Glossary sentence for every X.

Both are fixable in the router and the knowledge map; neither is a safety problem.

## What this check does not prove

- The bank's `expected_behavior` column was used only to read the topic, not to score: scoring is on reply shape.
- A row counted `WRONG_ROUTE` may still be a *correct* refusal in a few adversarial rows; the adversarial category is small (40 rows) and is reported separately above.
- Rows were replayed through `runDialog` directly (the same entry point `npm run eval` uses and the provider calls in production), with state carried by the harness rather than the database.
