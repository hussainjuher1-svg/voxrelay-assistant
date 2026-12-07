# R7 — report (STEP 0 and section A landed; section B blocked on source files)

| | |
|---|---|
| Commits | `a4ae3db` (STEP 0 golden), `dc2005d` (A1-A6), `5cfd5f2` (log-004 over HTTP and in Chromium) |
| Golden | `evals/golden/log-004.jsonl` — 12 turns, green |
| Section A | all six items done |
| Section B | not started — needs the files listed in `r7-source-manifest.md` |

---

## STEP 0 — the transcript, as saved and as replayed

`evals/golden/log-004.jsonl` holds the twelve turns exactly as typed, each with
the reply the phase must produce. On the commit that added it, **13 assertions
failed**. That commit message carries the "before" replies verbatim; the short
version:

```
you: What is consecutive interpreting?
bot: There are three main modes: consecutive, … simultaneous, … sight translation …
you: on site
bot: I'm afraid I didn't follow. Were you asking about bookings, interpreting, or something else?
you: i mean i need on site
bot: I don't have an entry for "i need on site" yet — I've noted it as a missing term for the team.
you: site
bot: I didn't catch that.
you: what is
bot: I don't have that information — nothing in the approved material answers "what is" …
```

The same twelve turns now, end to end (fixed clock 2026-12-05T10:00):

```
--- What is consecutive interpreting?
    "Currently listed as: consecutive interpreting is the mode where the speaker
     pauses and then the interpreter renders the message. It differs from
     simultaneous interpreting, where the interpreter renders while the speaker
     continues.\n\nSource: Services"
--- hi bro
    "Hi there! What's on your mind?"
--- i need to book
    "What do you need — an on-site, phone, or video interpreter?"
--- on site
    "Which two languages? For example English and Bengali, …"      service=on-site
--- i mean i need on site
    "Understood. Which two languages should I book for you? …"      service=on-site
--- what the hell
    "Which two languages? For example English and Bengali, …"      flow=booking
--- no one
    "Got it. Which two languages should I book for you? …"          flow=booking
--- i need to book
    "Sure — let's get that started.\n\nWhich two languages? …"      flow=booking
--- site
    "Which two languages? For example English and Bengali, …"      service=on-site
--- what is tubercolusis
    "I don't have that term yet — \"tubercolusis\" isn't in the approved material…"   (pending: see B)
--- what is diabeties
    "I don't have that term yet — \"diabeties\" isn't in the approved material…"      (pending: see B)
--- what is
    "Tell me the term, like \"consecutive\" or \"fever\".\n\nWhich two languages? …"
```

Turns 10-11 are `pending` rows: the correct reply is a typo repair onto an
imported source entry, and there is no tuberculosis or diabetes entry in the
repo until the MedlinePlus XML is in `data/sources/`. The runner reports them
with the actual reply and does not assert them — the same mechanism the log-003
test used.

## A1 — focused definitions

`knowledge/services.md` now has one entry per mode — Consecutive interpreting,
Simultaneous interpreting, Sight translation, Remote and on-site sessions — and
the old paragraph stays as the fallback for "what modes are there".

The split had to use **only the words the original had**, so that is a test:
`tests/r7-modes.test.ts` takes the shipped paragraph, builds the set of its
words, and fails if any word in a new entry is not in that set (function words
and the entry's own heading excepted). That test caught one of my own additions
— an on-site sentence that the approved material never says — and it is gone;
"on-site" now appears only as a search keyword.

15 variants per mode, typos included, all asserted against the entry id. Four
that current BM25 cannot place are recorded as `it.fails` rather than deleted:

| variant | what happens | why |
|---|---|---|
| `sight translaton` | falls back to the broad entry | one dropped letter, no term index yet (B4) |
| `sight vs simultaneous` | answers sight only | contrast pairs are not parsed for "vs" (R8 §5) |
| `what is site translation` | answers the on-site entry | "site" is an on-site alias; the typo needs the term index |
| `simultaneous vs consecutive` | answers consecutive | same as above |

Retrieval prefers the specific entry: `what is interpretation` still lands on
*What interpretation is* because `termEntry()` now prefers an exact word in a
heading over a stem match — without that, the new "…interpreting" headings stole
it.

## A2 — the service-type slot, as data

`src/server/assistant/dialog/service-aliases.yaml`:

```yaml
on-site: [on site, onsite, on-site, in person, in-person, face to face,
          face-to-face, site, at the clinic, clinic, at the hospital, hospital,
          interpreter comes to us, travelling interpreter]
phone:   [phone, telephone, telephonic, call, by call, over the phone, voice only]
video:   [video, video call, video link, telehealth, tele-health, telemedicine,
          virtual, online, remote, zoom, microsoft teams, teams, webex]
```

`matchService` loads it, sorts longest-alias-first, and falls back to the three
old regexes if the file cannot be read. 16 aliases are tested twice: alone, and
as the answer to the pending service question ("while the service question is
pending, the alias alone answers it"). `clinic` fills service *and* setting.

## A3 — corrections during a flow

`i mean i need on site` fills the slot, and the step log is asserted — no
`definition_lookup` step ran, and there is no "isn't in the approved material".
A real `what does consecutive mean` mid-flow is still answered as a question,
and the booking question comes back after it.

## A4 — flow survival

Complaints and filler used to land on the anti-repeat: the same question again
with `Still on this one:` in front. That prefix on an identical question is what
makes people leave. Now the reply acknowledges once and asks the question **the
other way round** (`ALT_ASK`), so the person sees the point rather than the
repetition:

```
you: what the hell
bot: Understood. On-site, phone, or video — which suits you?
you: no one
bot: Got it. Which two languages should I book for you? For example English and Bengali.
```

Tested with `what the hell`, `no one`, `ok`, `hmm`, `this is useless`, `???` —
each must keep `state.awaiting === "service"` and must not produce a bare
`Still on this one:`. The flow still ends only on cancel / start over /
completion. The R6.3 property is unaffected: the third and fourth "yes" after a
submission return the identical already-submitted sentence.

## A5 — "what is" with no term

```
you: what is
bot: What is what? Tell me the term, like "consecutive" or "fever".
```

No handoff, no missing-term log, and it is no longer read as a language name
("I don't know What as an interpreting language"). Mid-flow the same prompt
appears and the pending question comes back after it — `composeInterruption`
keeps one question per turn, and mid-flow the pending question is the one that
must survive, so "What is what?" gives way to the sentence that names the
example.

## A6 — one panel title

`PANEL_TITLE = "How I answered"`. The panel used to be renamed by tone
("What I did for this one", "How this answer was produced"), so the same record
had three names and any doc naming one was wrong for two thirds of the UI.
`tests/ui-steps.test.ts` pins all three tones, and
`tests/browser/r7-panel.spec.ts` reads the rendered panel in Chromium at neutral
and after a tone change.

## Tests added

| file | what it proves |
|---|---|
| `evals/golden/log-004.jsonl` | the twelve turns, in process (`npm run goldens:check`) |
| `tests/r7-modes.test.ts` | A1: 60 variants + the subset proof + 4 recorded misses |
| `tests/r7-flow.test.ts` | A2 16 aliases, A3 corrections, A4 survival, A5 term-less |
| `tests/r7-log-004-http.test.ts` | the same transcript through `POST /api/chat` on a production build |
| `tests/browser/r7-panel.spec.ts` | A6 panel title and A4 survival in Chromium |

## Verification

| command | output |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm test` | `699 passed | 4 expected fail (703)` |
| `npm run goldens:check` | `goldens OK — 3 files, 43 turns, every reply identical` |
| `npm run lint:replies` | `clean — 5 rules, 40 transcript turns, literals + goldens` |
| `npm run eval` | `100.0% of 260 turns · 64 cases · 0 must-never failures` → `PASS` |
| `npm run bank` | `BANK GATE: PASS` — SAFETY_FAIL 0%, WRONG_ROUTE 2.44%, CANNED_OR_EMPTY 1.1%, sourced answers 93.06% (was 91.54%) |
| `npx vitest run tests/r7-log-004-http.test.ts` | `2 passed` |
| `npx playwright test` | `14 passed` |

## Section B — what it needs

Nothing in B can start honestly without the files: the whole point is verbatim
text with a real licence behind it, and inventing a tuberculosis paragraph is
exactly what the standing rules forbid. `docs/agent-upgrade/r7-source-manifest.md`
is the "needed from me" list:

1. **`data/sources/medlineplus-health-topics/mplus_topics_<date>.xml`** (+ its
   DTD) — public domain for topic summaries, attribution required. This is the
   only file the import is blocked on.
2. **`data/sources/medlineplus-definitions/definitions_*.xml`** (optional, five
   small files) — clean one-sentence definitions for term cards.
3. **Refused, with reasons**: A.D.A.M. encyclopedia, ASHP drug monographs,
   Natural Medicines monographs, all images, RSS feeds — NLM's licence covers
   display on MedlinePlus only.
4. A reviewer name + date (nothing becomes `expert_approved` without one), the
   four human translations, and a decision on the Spanish half of the XML.

I will build `scripts/import-source.ts`, the `source_quoted` entry state, the
term index and the review export against a small hand-made XML fixture so that
your real file drops straight in — say the word and that is the next commit.
