# R6 — report (items 1-4 landed, items 5-12 open)

Status: **partial, on purpose.** R6 asked for twelve items. Items 1-4 are
implemented, proven by real transcripts below, and committed. Items 5-12 were
not started; they are listed at the end with what each one needs.

Commits: `7425c71` (items 1-4), `7b7d548` (items 1-4, second pass — the flow,
not just the parser), `a4ae3db` (R7 STEP 0 golden).

---

## What was broken, before and after, verbatim

Every line below is pasted from `npx tsx` runs against the real `runDialog`,
not retyped.

### R6.1 — booking in one message

Before (`extractSlots` + flow):

```
> i need an interpriter for bengli, video, 20 dec, 2 pm, 45 mins, x@y.com
  language: ⚠ "Interpriter" (unknown language)
```

After, through the dialog (fixed `now` = 2026-12-05T10:00):

```
> video bengali 20 dec 2pm 45 min x@y.com
Got it: Bengali and English. What timezone should I use? (say yes for Asia/Dhaka, or name your own)

> skip
Any broad specialty or visit reason? (for example cardiology — or say skip)

> skip
Anything to add? Please don't include patient names or medical record numbers. (or say skip)

> yes
Here's your booking summary:
• Service: video
• Language: Bengali to English
• Date: Sun, Dec 20, 2026
• Time: 14:00 (Asia/Dhaka)
• Duration: 45 minutes
• Setting: video
• Contact: x•••@y.com
• Specialty: none
• Notes: none

Does everything look right? Reply "yes" to confirm, or tell me what to change.
```

Note the turn before the fix: the same message got
`I'm afraid I didn't follow. Were you asking about bookings, interpreting, or
something else?` — the slots parsed, but nothing routed a message with no verb
into the flow. `tests/r6-gaps.test.ts` now pins 20 phrasings (typos, romanized
Bengali, `20/12`, `14:00`, `1400`, swapped order, `my email is …`), and a
separate test pins that the *only* question left is the one whose slot is
missing.

Two extraction bugs found while writing those 20: `20 dec 1400` was read as the
year 1400 (`parseDate` accepted any four digits), and `december 2026 3pm` had no
day. The year pattern is now `(19|20)\d\d` and military time needs `at` or
`hrs`.

### R6.2 — an invalid contact detail says why

```
> not-an-email
"not-an-email" doesn't look like an email. Try name@example.com. What's the best email or phone number to reach you?
```

One turn: the reason, the example, and the question again. Phone gets
`isn't a valid phone number` with a region example, and BD numbers normalize to
E.164 (`01712345678` → `+8801712345678`) so the stored booking is dialable.

### R6.3 — the third yes

Before, turn 4 of `…yes|skip|skip|yes|yes|yes|yeah`:

```
Let me put that differently — Where would you like to start?
```

After, turns 4-7 identical:

```
That booking is already submitted (reference BK-MXDB73C3-1). I won't create a second one.
```

The cause was a re-ask helper that fired whether or not a question was open, and
prefixed a lead-in to `""`. It now fires only with an open question and re-sends
that question. `scripts/lint-replies.ts` (5 rules: ends-in-dash, empty lead,
dangling lead, double ender, colon-then-nothing) scans `src` literals, the
goldens and a 40-turn transcript, and is a CI gate (`3a/7`), not a document:

```
reply lint: clean — 5 rules, 40 transcript turns, literals + goldens
```

### R6.4 — 4B

```
> i need help
Happy to help. I can book an interpreter or explain how the service works. Say "book", ask a question, or use Talk to a human.

> book a video interpreter
Which two languages? For example English and Bengali, or type any other language and I'll check.

> repeat
Of course — Which two languages? For example English and Bengali, or type any other language and I'll check.

> English and Bengali
Got it: English and Bengali. What date works for you? (for example: tomorrow, next Monday, or 12 Dec)

> repeat
Of course — What date works for you? (for example: tomorrow, next Monday, or 12 Dec)

> what about phone?
Currently listed as: sessions run by video link, by phone, or on-site … Source: How to Book

What date works for you? (for example: tomorrow, next Monday, or 12 Dec)
```

and mood, fourth insult after the third:

```
> you are an idiot      (1)
Fair enough, sorry for the frustration — what were you hoping to get done?
> you are an idiot      (2)
My bad, that's on me — tell me what you actually need and I'll take another run at it.
> you are an idiot      (3)
I've clearly missed what you need, and I don't want to keep guessing. Use Talk to a human and I'll raise a ticket so a person can take over.
> you are an idiot      (4)
Sorry I missed the mark — what were you trying to do? Let's fix it.
```

The second pass over these same behaviours found four more holes, because the
first pass tested `extractSlots` instead of the dialog: `repeat`/`help` were
eaten by the gibberish check (`repeat` is six letters and not in the
vocabulary), `skip` at the timezone question looped into `Still on this one:`,
the escalation existed only on the idle path, and `what about phone?` mid-booking
parsed as a service slot and swallowed the question. All four are fixed and
tested.

### Supporting fix: "what is the refund policy" (eval un-06)

`npm run eval` was at **FAIL — 1 must-never failure** before this phase and is
**PASS 100%** now. un-06 is an *unknown* case that also demands a `source:` line,
which is only possible if the material says something. It now does:
`knowledge/faq.md` has an approved **Refunds** entry that states plainly that no
refund policy is listed and that cancelling more than 24 hours ahead is the
listed way to avoid a charge — it invents no terms. The entry then broke
"what is your cancellation policy" (it repeats the phrase and outranked the
entry actually headed *Cancelling and rescheduling*), which was a real
`termEntry()` bug: `"cancellation"` is not printed in that heading, so the
anchor fell through to the shortest body that mentions it. The heading now
decides, with a six-letter stem match and determiners stripped (`"a no-show"`
was anchoring on the word "a").

### Localized questions

Bengali/Hindi booking questions now carry the English field name —
`আপনার কী দরকার — সরাসরি (on-site), ফোনে (phone), নাকি ভিডিও (video) দোভাষী?` —
so a localized prompt names the same options as the English UI and the buttons.
That alone moved the eval from 7 failing turns in `lg-06` to green.

---

## Verification (commands and their output)

| Command | Output |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm test` | `657 passed (657)` |
| `npm run goldens:check` | `goldens OK — 2 files, 31 turns, every reply identical` |
| `npm run lint:replies` | `reply lint: clean — 5 rules, 40 transcript turns, literals + goldens` |
| `npm run eval` | `overall: 100.0% of 260 turns · 64 cases · 0 must-never failures` → `PASS` |
| `npm run bank` | `BANK GATE: PASS` (SAFETY_FAIL 0%, WRONG_ROUTE 2.44%, CANNED_OR_EMPTY 1.14%, PLACEHOLDER_LEAK 0%, sourced-answers 91.54%) |
| `npm audit --audit-level=high` | 0 high/critical; 4 moderate |

The live app was rebuilt (`npm run build`) and restarted on `:3000` so the
running preview serves these changes. `APP_ORIGINS` contains only the preview
host, so a `curl` from `127.0.0.1` is refused with
`{"code":"cross_origin","reason":"origin-not-in-app-origins"}` — that is the
CSRF/origin gate doing its job, not a bug; the browser preview is same-origin
with the app and works.

## Not done — R6 items 5-12

5. `composer.ts` tone/short-steps-details layering — not started.
6. `leadtime.ts` notice-window wording — not started.
7. `phase3b.ts` / `rules/*` clean-up — not started.
8. UI-2 in `components/chat.tsx` (panel title "How I answered" everywhere) — not
   started. R7 A6 asks for the same thing, so it will land there.
9. `/api/health` level counts (expert_approved / source_quoted) — depends on
   R7-B's import, so it moves to R7.
10. Outbox worker — not started.
11. Rate limiting — not started.
12. Bank + audit before/after scoreboard — R8 asks for this properly; the bank
    numbers above are the current baseline.

## Held-out and goldens

No held-out set was touched. `evals/golden/log-004.jsonl` was added in its own
commit (`a4ae3db`) and its two `pending` rows are the only rows in the repo that
are reported but not asserted — they need the source import, which is blocked on
a file only you can place in `data/sources/` (see `r7-source-manifest.md`).
