# How to teach the assistant a new thing

Five minutes, no model training, no deploy of a new service. Pick the case that
fits what you are adding:

| You want the assistant to… | You add | Where |
|---|---|---|
| recognise a new kind of message | an **intent** | `src/server/assistant/rules/intents/*.yaml` |
| know a fact | a **knowledge entry** | `knowledge/*.md` |
| know a language exists | a **registry row** | `data/languages.yaml` |
| say something in a new way | **reply variants** | the intent file |
| be sure it never breaks again | an **eval case** | `evals/suite/*.jsonl` |

---

## 1. Find out what it is doing today

```bash
npm run eval                                  # the whole suite
npm run review:export                         # what people actually asked
cat evals/review/unknown-*.jsonl | head       # messages it could not place
cat evals/review/thumbsdown-*.jsonl | head    # replies people disliked
```

Each review row already contains the sentence, the intent it fell into, the step
log and the whole transcript — enough to write a case without guessing.

You can also ask the engine directly:

```bash
npx tsx -e 'import {classifyMessage} from "./src/server/assistant/rules/classify";
console.log(classifyMessage("i need a sign language interpreter"))'
# → { intent: "booking_request", confidence: 0.65, matchedPattern: "interpreter" }
```

---

## 2. Add an intent (a new kind of message)

Create `src/server/assistant/rules/intents/<name>.yaml`:

```yaml
id: sign_language
label: "sign language"
priority: 60            # higher wins ties; complaints/safety live at 90+
patterns:               # short phrases a person would actually type
  - sign language
  - asl
  - deaf
examples:               # documentation only, used by the classifier report
  - i need an asl interpreter
  - do you have sign language interpreters
variants:
  casual:
    - "We can look at sign language for you — want me to start a booking?"
  formal:
    - "Sign language can be requested. Would you like me to start a booking?"
```

Rules that keep the engine predictable:

- **patterns are matched as an ordered subsequence** of the message, with fuzzy
  tolerance. Keep them 2–4 words. A single letter or a 4-letter word that differs
  only by swapping the last two letters will not fuzzy-match (that is what stops
  "does" becoming "dose").
- **do not put a negation in a pattern** unless the intent *is* negation.
- **priority** resolves ties: safety 96, medicine 94, complaint 92, booking 88.
- one file per intent, `id` must be unique and snake_case.

Then:

```bash
npx tsx scripts/train-nlu.ts     # only if you changed data/training/*.jsonl
npm test                         # the intent catalogue is validated by tests
```

`tests/rules.test.ts` fails if a new intent has no variants, a duplicate id, or
a pattern that is a single common word.

---

## 3. Add example messages (make the classifier more confident)

The statistical second opinion reads `data/training/intents-train.jsonl`:

```jsonl
{"text": "ami ekjon sign language interpreter chai", "intent": "sign_language", "src": "review-2026-12-06"}
```

- 5–15 new lines per intent is plenty; the rules already carry the precision.
- keep `intents-heldout.jsonl` untouched — it is the honest accuracy check.
- keep safety intents out of the statistical set (`SAFETY_ONLY` in
  `tests/nlu.test.ts`); they must fire from rules, not from a probability.
- re-run `npx tsx scripts/train-nlu.ts` after editing, then `npm test`.

---

## 4. Add a reply

Replies live with the intent, in three tones:

```yaml
variants:
  casual:      # lowercase or short input
    - "Sure — I can set that up."
  formal:      # capitalised, complete sentences
    - "Certainly — I can arrange that."
  escalated:   # after repeated frustration
    - "I'm sorry — let me get a person for you."
```

- one sentence, under 60 words, no marketing, no exclamation marks.
- **never** put a placeholder in a reply (`[TODO]`, `SAMPLE`, "mock"): the eval
  suite fails the build on those words.
- if the reply states a fact, the fact belongs in `knowledge/`, not here.

For a knowledge answer, edit `knowledge/<file>.md` — one `## Heading` per entry,
then a `- keywords:` line and a `- sample questions:` line. The loader picks the
change up on the next request; there is no index to rebuild. `npm run eval` will
tell you if a phrasing stopped matching.

---

## 5. Add an eval case (make it permanent)

Add a line to the right file in `evals/suite/`:

```json
{"id":"sl-01","category":"booking","turns":[
  {"user":"i need an ASL interpreter","expect":{"intent":"sign_language","contains":["booking"]}}]}
```

Then:

```bash
npm run eval                 # must stay at 100 %, and must never report a must-never failure
npm run eval -- --self-test  # confirms the harness still catches bad replies
```

Checklist for a good case:

- the `user` line is copied from a real message when possible;
- `contains` uses words the reply *must* say, not words it happens to say today;
- `lacks` is for things that must never appear (invented prices, "human" on a
  greeting, a placeholder);
- if it is a real transcript, put the file in `evals/transcripts/` instead —
  every failure there is a must-never failure.

---

## 6. Ship it

```bash
npx tsc --noEmit && npm test && npm run eval && npm run build
```

Commit the intent file, the knowledge change, the training rows and the eval
case **together** — that is what makes the change reviewable and reversible.
