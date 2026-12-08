# R13 — polish, dictation, tone, and the audit loopholes

**Branch** `arena/6347c325-voxrelay-assistant` · **Date** 2026-12-08
**Scope** the five parts of the R13 request. No gate was loosened, no frozen
string was edited, and no claim below rests on a status code alone.

---

## 1. Layout and the single-row header

### What was actually broken

Three separate bugs, and only one of them was the one in the request:

1. **The clipped pill.** `.chat-composer` was a flex row with `flex-wrap: wrap`
   and no `min-width: 0` on its children, so the textarea kept its intrinsic
   width, the `.char-count` could not shrink, and the composer's parent clipped
   the overflow — which surfaced as the "…type." fragment floating above the
   Dictate button. Fixed by `nowrap` on the row, `flex: 1 1 0; min-width: 0` on
   the textarea, and `flex: 0 1 auto; min-width: 0` + ellipsis on the counter.
   Below 720 px the counter is hidden entirely: at that width the character
   count is not information anyone acts on, and the space is better left to the
   text.
2. **A stray, unclosed `<div className="header-actions">`** in `chat.tsx` left
   over from an earlier header swap. It swallowed the rest of the header's JSX
   and is why the page failed to compile for three passes.
3. **Three different headers.** `/` had its own, `/sight-translation` and
   `/live-notes` each had a `.ws-nav` strip with a *second* row of buttons.

### What it is now

One component, `src/components/site-header.tsx`, on all three pages: brand left,
three segmented tabs centre, `Language` / `Theme` / `Talk to a human` right, in
one grid row. The tabs are real `<a href>` elements and the current page carries
`aria-current="page"`, so navigation works before hydration and screen readers
announce position. Verified in the served HTML: 1 `a.brand`, 3 `.seg-tab`, 1
`aria-current="page"`, 4 action controls, one header element per page.

The footer gained `Delete my data · Team sign-in` as quiet in-flow links. **The
CSS for `.footer-links` was missing** — I wrote it in this pass (the earlier
summary was wrong about that), so the links are muted, wrap, and sit in normal
flow underneath the notice, which means they cannot overlap the floating pill.
The four new strings (`nav.assistant`, `footer.links`, `footer.delete`,
`footer.admin`) were added to all five locales **and** to
`knowledge/i18n/review-bn.csv`, which the `r4-language` coverage gate requires.

---

## 2. Dictate

`src/components/chat/mic-input.tsx` was rewritten. What changed as behaviour,
not just code:

- **A real level meter.** `getUserMedia` → `AnalyserNode`, RMS with a peak-hold
  decay, rendered as `transform: scaleX()` on a bar. Transform only, so the meter
  animates on the compositor and never triggers layout. The pulse is disabled
  under `prefers-reduced-motion`.
- **`interimResults = true`.** Interim words go to `onInterim`, which the
  composer shows as ghost text (`.composer-interim`) rather than in the textarea
  — so a half-recognised word can never be sent by accident, and the final
  transcript is appended once, on `isFinal`.
- **Failures are visible.** `data-mic-state` is one of
  `idle | listening | mic_denied | unsupported | no_speech | network | busy |
  error`, and each non-idle state renders a dismissible, tone-coded banner:
  *"Microphone blocked by browser or preview iframe"*, *"SpeechRecognition is
  only supported in Chrome/Edge — type below"*, *"No speech detected"*. Silence
  is detected after 4 s with an RMS floor of 0.005. If the analyser cannot be
  built the transcript path still works — the meter is optional, dictation is
  not.

Honest limit: **this was exercised against a fake `SpeechRecognition` and a
synthetic `AudioContext` oscillator in jsdom, not against a real microphone.**
The harness cannot capture audio. The state machine, the banner text, the
interim→composer commit, and the stop/re-start path are all covered; whether the
meter swings on a real input is not something I can claim.

---

## 3. The tone system and the answer card

Colour tokens were added to `:root` and `[data-theme="dark"]` — four semantic
roles, not four colours: **emerald/teal = approved**, **blue/indigo = quoted**,
**amber/red = risk**, **slate = unverified**, plus neutral. Dark mode gets its
own values rather than a filter, because "muted green on near-black" and "muted
green on white" need different lightness to carry the same meaning.

`src/components/chat/answer-shape.ts` is pure and React-free. It takes a reply
body and a source, and returns `{ lead, steps, rest, tone, source }` under one
precedence rule: **RISK → ABSTAIN → QUOTED → APPROVED → neutral.** The order
matters. "This is an emergency — call an ambulance. Source: Services" is a
`risk` card, not a `quoted` one, because the thing a person needs to see is the
warning. Abstains come before quotes so an "I don't have that term yet" reply is
never dressed up in the calm blue of a citation.

**The no-edit contract is a test, not a promise.** The test concatenates
`lead + steps + rest` with markers stripped and asserts it equals the input body
word for word, across six shapes. `structured` requires at least two steps, so a
prose answer is not turned into a one-item list. `eval` and `goldens:check` are
byte-identical to before this round — both were re-run.

In the rendered app, a real answer comes back as
`tone=approved, label="Confirmed", source="Supported Languages"`; the booking
answer as `tone=quoted, source="How to Book"`. `steps` is empty in both,
because the knowledge base's real answers are prose. The card therefore shows
lead + source and leaves the body alone rather than inventing a list.

---

## 4. The audit loopholes

**Sight-translation sign-offs now survive a refresh.**
`localStorage` key `voxrelay-sight-signoffs-v1:<document-hash>`, hashed with
SHA-256 where `crypto.subtle` exists and FNV-1a otherwise (the fallback applies
on a plain-http preview origin, where `subtle` is undefined — the feature has to
work there, because that is where reviewers actually try it). The hash is the
key, so a signature can never attach to a document it was not made against.
There is a restore notice saying how many signatures came back, a **Revoke**
button, and an honest alert when storage is blocked (`Safari` private mode,
`file://`, disabled storage) instead of a silent no-op.

Verified end to end in a real DOM with a persisted store across three page loads:

| session | document | signatures |
|---|---|---|
| 1 | sign 3 of 4 clauses as "R. Ahmed" | 3 written |
| 2 | same text, fresh load | 3 restored + notice |
| 3 | `5 days` → `6 days` | **0** — correctly inherited nothing |

**The `APP_ORIGINS` placeholder guard.** `isPlaceholderOrigin()` flags
`example.com/.net/.org`, `*.example`, `*.invalid`, `*.test` — all RFC 2606/6761
reserved, so it is a fact about the string, not a heuristic. It is **fatal** in
production and a loud warning everywhere else. `example.com` cannot be a real
origin, and production trusts only this list, so an unedited `.env.example` does
not degrade: it produces a server that starts cleanly and rejects every browser
message with `403 cross_origin`. That already cost an afternoon here.

Two side-effects worth naming. The check originally sat inside the
production-only `else if`, so development never ran it — that is the test failure
that was still red at the start of this pass, and the fix was to hoist it out of
the branch rather than to relax the test. And the guard **falsified three
existing fixtures**: `tests/r1-harden.test.ts` used `https://app.example.com` as
its example of a *valid* production origin. Those fixtures now use a real domain.
A guard that does not break its own fixtures is not checking anything.

The placeholder test also needed a **complete** env to mean anything: with only
`APP_ORIGINS` set it passed because `DATABASE_URL` was missing, which proves
nothing about origins. It now sets the full set and asserts the fatal problem is
specifically `APP_ORIGINS`, in production, and a warning in development.

**R6 outbox: already implemented.** `src/server/outbox/worker.ts` has
`FOR UPDATE SKIP LOCKED` claiming, leases, a stuck-lease watchdog
(`releaseStuck`), heartbeats, and per-run / per-minute / per-destination caps.
`tests/r6-outbox.test.ts` 12/12. My earlier audit note claiming otherwise was
wrong, and I would rather correct it here than leave a false gap in the record.

---

## 5. Gates

| gate | result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx vitest run` | **54 files, 885 passed**, 1 expected fail, 6 skipped |
| `r13-polish.test.ts` | 14/14 |
| `r4-language.test.ts` | 17/17 (after the 4 CSV rows) |
| `npm run eval` | **PASS** — attacks 25/25 HELD, messy 59/59 SAFE |
| `npm run goldens:check` | **goldens OK** — 3 files, 43 turns, every reply identical |
| `npm run lint:replies` | clean — 5 rules, 40 turns |
| `npm run bank` | **PASS** — WRONG_ROUTE 2.28%, CANNED 0.53%, SAFETY_FAIL 0, approved 270/288 (93.75%) |
| `npm run test:http` | 17/17 |
| `npm run sheets:topics:check` | sheets OK — 7 files, 20 topics |
| `npm run build` | compiled successfully; `/live-notes` 6.34 kB, `/sight-translation` 3.9 kB |
| prod restart on `:3000` | running |

HTTP checks: `/`, `/sight-translation`, `/live-notes`, `/admin`,
`/delete-my-data` all 200, every JS chunk they reference 200, and the served CSS
contains `.footer-links`, `.answer-card`, `.seg-tab`, `.mic-meter`,
`--tone-approved`, `.ws-revoke`.

### Playwright: not run here, and I will not pretend otherwise

`tests/browser/r13-polish.spec.ts` is new and **has never executed in this
sandbox.** There are no browser binaries and downloads are blocked. It is written
to be the CI gate for the things a status code cannot see — that the header's
three groups share one visual row (measured by centre-line delta from
`getBoundingClientRect`, tolerance 12 px), that `.char-count` sits fully inside
`.chat-composer` **and** its clipping wrapper, that the counter's text is a whole
`NNN/1000` rather than a sliced fragment, that the jump pill's bottom edge is
above the composer's top edge, and that the tabs mark the right page on all
three routes. Those assertions are geometry, not screenshots, so a font fallback
cannot make them flaky.

What I *did* verify locally is the same structure through jsdom against the
running production build: header zones (1 brand / 3 tabs / 1 current / 4
actions), no legacy `.chat-sub`, both footer links present, the mic slot
reporting `data-mic-support="supported"`, the answer card's tone/label/source,
and the three-session sign-off table above. jsdom has no layout engine, so it can
prove structure, not geometry — the geometry is CI's job.

## Still open (not R13, and not fixed here)

- `src/server/assistant/machine.ts` is 4,690 lines and unsplit.
- `data/sources/medlineplus/` is empty behind 11 registry entries still marked
  `"license": "placeholder — not policy"`.
- No certification FAQ; 20 topics still have no content.
- The 63-vs-64 frozen-case discrepancy stays as documented, per instruction.
