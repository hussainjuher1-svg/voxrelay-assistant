# Translation review — R4

Every Bengali, Hindi, Arabic and Urdu string in this product was **written in R4
and has not been checked by a native speaker**. The files here are the review
sheets and nothing else: they are the shortest path from "machine-written copy"
to "copy a native speaker has signed".

| file | what is in it | rows |
| --- | --- | --- |
| `review-bn.csv` | every Bengali string: intent replies, booking-flow questions, UI labels, romanized examples | 73 |
| `review-hi.csv` | the same for Hindi | 67 |
| `review-ar.csv` | Arabic UI labels (no rubber-stamped reply variants are shipped for Arabic) | 21 |
| `review-ur.csv` | Urdu UI labels | 21 |

Columns: `key, kind, locale, english_source, translation, reviewed, reviewer,
reviewed_at, notes`.

- `kind` is `reply` (a bot line), `ui` (an interface label) or
  `romanized-example` (a spelling the recogniser teaches itself).
- For `romanized-example` rows the `english_source` column is what the
  normaliser produces, so the reviewer can see the meaning the engine assumed.
- `reviewed` is `false` on every row. **It stays false until a person who reads
  the language has read the row and put their name and the date in the next two
  columns.** `tests/r4-language.test.ts` asserts that no row claims otherwise.

## How a reviewer works

1. Open the CSV in a spreadsheet. Filter `kind = reply` first — those are the
   lines a patient actually reads.
2. Check three things, in this order: (a) is the meaning the same as the
   English, (b) is the tone right for a worried patient, (c) does it promise
   anything the product cannot do (a human calling back, a price, a guarantee).
3. Fix the text in place, then set `reviewed` to `true`, add your name and the
   date.
4. The same text lives in code: `src/server/assistant/rules/intents/*.yaml`
   (`variants.bn` / `variants.hi`), `src/server/assistant/dialog/questions.yaml`
   (booking-flow questions), `src/i18n/messages/*.json` (UI) and
   `src/server/assistant/nlu/romanized/*.yaml` (romanised spellings). Paste the
   approved wording back into those files and set `reviewed: true` in the pack
   header.

Until then the product says what is in these sheets, and `/api/health` reports
`languages.replyVariants[].reviewedIntents: 0` so nobody can mistake a written
translation for a checked one.

## Regenerating

```bash
npm run i18n:review-sheet
```

This rewrites the four CSVs from the current code. **It resets every `reviewed`
column to `false`** — run it before a review round, never after.
