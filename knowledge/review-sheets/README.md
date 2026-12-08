# Review sheets — how to fill them in

Each sheet holds up to 200 topics, most-asked first. One row per topic.

| column | what to do |
|---|---|
| `topic` | leave as is — it is the bank's topic name and the import key |
| `draft` | read it. Six fields: `short`, `plain`, `interpreter_note`, `example`, `confusions`, `related` |
| `reviewer_decision` | `approve` (use the draft as written), `edit` (use `corrected_text`), `reject` (not a term we should answer), or `skip` |
| `corrected_text` | required for `edit`. Write the answer the assistant should give, in plain English |
| `translation_bn` | optional Bengali, only if you are qualified to write it. Never machine-translated |
| `translation_ar` | optional Arabic, same rule |

**`[NEEDS EXPERT]`** means the repo had no source text for that field. Do not
leave a field as `[NEEDS EXPERT]` in an `approve` row: the import refuses it,
because a placeholder must never reach a patient.

A row with an empty `reviewer_decision` is ignored by the import — partial
sheets are safe to return.

## The FAQ sheet

`faq.csv` is the same format with three different columns (`state`,
`current_answer`, `source_note` instead of the six draft fields). It exists
because three of the seven policy answers live today contain the sentence "not
confirmed yet — to be confirmed by the team", said to the patient. The sheet
asks the one person who can end that sentence to end it.

`state` is `UNCONFIRMED` when the served answer says nobody has confirmed the
policy, and `as-written` otherwise. A bare `approve` on an `UNCONFIRMED` row is
not enough — put the confirmed wording in `corrected_text` and use `edit`.

Import a returned sheet:

    npm run review:import -- knowledge/review-sheets/returned/sheet-01.csv \
      --reviewer="A. Rahman, medical interpreter" --date=2026-12-10

The importer writes approved entries into `knowledge/terminology.md`, refuses
answers that contain a placeholder, and prints what it changed.
