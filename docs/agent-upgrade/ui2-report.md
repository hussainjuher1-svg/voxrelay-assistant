# Phase UI-2 — next-level interface and honest "live steps"

Branch `phase-r1-bookings-outbox-admin` · base commit `3e37c2b` (R2) · 2026-12-07
Scope respected: **no intent, knowledge, router or eval/golden changes.** The engine is
byte-for-byte the R2 engine; this phase changes the UI, the design tokens, and the SSE event
format (one new `steps` event).

Every number in this report was printed by a command in this session. The two scripts that
produce the evidence are in the repo and re-runnable:

```
node scripts/dev/ui-shots.mjs  https://localhost:3443 docs/agent-upgrade/ui2-shots
node scripts/dev/ui2-before.mjs https://localhost:3445 docs/agent-upgrade/ui2-shots/before
node scripts/dev/ui2-audit.mjs https://localhost:3443
```

---

## 1. Live steps — what the stream sends

The dialog engine already logs every step it runs (`StepLog[]`, with its own `durationMs`).
UI-2 adds **one** SSE event that carries that log for the turn, sent before the first token:

```
event: steps
data: {"type":"steps","tone":"casual","totalMs":8,"steps":[
  {"step":"normalize","action":null,"ms":0,"ok":true},
  {"step":"detect_intent","action":null,"ms":6,"ok":true},
  {"step":"route_precedence","action":null,"ms":0,"ok":true},
  {"step":"update_session_state","action":null,"ms":0,"ok":true},
  {"step":"build_reply","action":"definition_lookup","ms":0,"ok":true},
  {"step":"choose_action","action":"definition_lookup","ms":0,"ok":true},
  {"step":"execute","action":"definition_lookup","ms":1,"ok":true},
  {"step":"check_result","action":null,"ms":0,"ok":true},
  {"step":"choose_action","action":"retrieve","ms":1,"ok":true},
  {"step":"build_reply","action":"final","ms":0,"ok":true}]}
```

Full capture (meta → steps → 64 token events → done) is in
`docs/agent-upgrade/ui2-evidence/stream-and-a11y.json`.

Rules that keep it honest, each with a test in `tests/ui-steps.test.ts` (16 tests):

| rule | how it is enforced |
|---|---|
| never invent a step | `groupSteps()` maps only engine steps; anything it cannot name in the user's language is **dropped**, not guessed (`"some_future_tool" → []`) |
| no phase that did not run | a greeting has no "Looking this up"; a booking has an availability phase only when `check_availability` ran |
| real durations | the numbers are the engine's `durationMs`, summed per phase — including `0`, shown as `<1 ms` |
| no thinking state under 300 ms | `shouldShowThinking(elapsedMs, streamingText)`; measured live: first byte **22–25 ms** on this build, so the state correctly never appears |
| no artificial delay | the only timer in the client starts at 300 ms and only flips a flag; the streaming loop has no sleeps added by UI-2 |

What the user sees:

1. **Waiting** (only if the wait is real): `• • • Thinking…` — dots + label, no step list,
   because no steps have arrived yet. Labelled by tone: casual "One sec…", neutral
   "Thinking…", formal "Working on your request…".
2. **Streaming**: collapses to one line `✓ How I answered · 3 steps · 41 ms`.
3. **Finished**: the same line is the button that opens the panel: the three real phases with
   check marks and their own durations, then `Understood as`, `Confidence` (band + raw %),
   `Answer from` (entry title **and** entry id, e.g. `languages#confirmed-languages`), `Tone`.

Labels live in `src/components/chat/step-labels.ts` — data only, three tones, no logic:

| phase | casual | neutral | formal |
|---|---|---|---|
| understanding | Reading your message | Understanding the question | Reviewing your request |
| safety | Checking it's safe to answer | Checking safety | Reviewing safety policy |
| knowledge | Checking that for you | Looking this up | Consulting the knowledge base |
| availability | Looking at the calendar | Checking availability | Confirming availability |
| writing | Writing the reply | Writing the reply | Composing the response |

**Bengali: intentionally absent.** The brief says Bengali labels arrive with R4's reviewed
translations. `tests/ui-steps.test.ts` asserts the data file contains no Bengali characters,
so a machine-translated status line cannot slip in above a medical answer. The label is
rendered with `lang="en"` so a screen reader does not try Bengali pronunciation on English.

The source chip now names the entry it came from (`title="Knowledge entry: …"`,
`data-entry-id`) and the panel spells the id out.

---

## 2. Before / after

Both sets are two builds of this repo, not a description: `before` is commit `3e37c2b` built
in a git worktree and served on :3001 behind the same HTTPS front, `after` is this working
tree. Same viewports, same prompts, same browser, `deviceScaleFactor: 2`.

| state | before | after |
|---|---|---|
| welcome | `ui2-shots/before/01-welcome-light.png` | `ui2-shots/01-welcome-light.png` |
| short chat | `before/02-short-chat-light.png` | `02-short-chat-light.png` |
| long answer + list + source | `before/05-long-answer-list-source.png` | `05-long-answer-list-source.png` |
| error | `before/07-error-state.png` | `07-error-state.png` |
| dark | `before/06-dark-mode.png` | `06-dark-mode.png` |
| mobile 360 | `before/08-mobile-360-light.png` | `08-mobile-360-light.png` |
| RTL (Arabic) | `before/10-rtl-arabic.png` | `10-rtl-arabic.png` |
| thinking | — (does not exist) | `03-thinking-collapsed.png`, `03b-thinking-expanded-no-steps-yet.png` |
| "How I answered" | — (does not exist) | `04-how-i-answered.png` |
| mobile dark | — | `08b-mobile-360-dark.png` |
| tablet 768 | — | `09-tablet-768-light.png` |
| RTL at 360 | — | `11-rtl-mobile-360.png` |

Measured before/after facts from the same runs:

```
beforeStepsLine  0          # no steps line existed
beforePlaceholder "Type a message… (Enter to send, Shift+Enter for newline)"
beforeErrorText   "Something went wrong on our side. …\nRetry"    # no title, no code
beforeHumanLink   0          # the failed card offered no person
after:  steps listed 3, entry id shown, failure card = title + specific text + Retry + Talk to a human + error code
```

**Two defects were found and fixed by building the "before" and looking at it:**

1. **The fonts were never applied.** `globals.css` re-declared `--font-sans` / `--font-serif`
   in `:root`; `:root` and the class next/font puts on `<html>` have equal specificity, so the
   later stylesheet won and the app rendered in the system stack — Inter and Newsreader were
   downloaded and unused. Fixed by composing `--ui-sans` / `--ui-serif` / `--ui-bengali`
   *from* the injected variables instead of redeclaring them. Verified:
   `{"inter":true,"newsreader":true,"notoBengali":true}`, and the welcome title now computes
   to `Newsreader, "Newsreader Fallback", …` (before: `Georgia, "Times New Roman", serif`).
2. **The mobile header overlapped the title** at 360 px (the controls covered the brand). Now
   it wraps, the subtitle is hidden under 560 px, and nothing overlaps
   (`mobileOverflow: 0`, `touch.under44: []`).

---

## 3. Typography

* **Newsreader** (serif) — welcome heading, answer headings, panel title. OFL 1.1.
* **Inter** (sans) — all UI and body text. OFL 1.1.
* **Noto Sans Bengali** — Bengali text (`:lang(bn)`, `[lang="bn"]`), weight 400/500/600,
  `--ui-bengali` chain falls back to Hind Siliguri → Noto Sans → sans-serif. OFL 1.1.
* All three are loaded with `next/font` (`display: "swap"`), self-hosted at build time —
  no runtime request to a font CDN, which also keeps the production CSP happy.
  `document.fonts.check()` for all three returns true after use (audit §5).
* Body 16.5 px / line-height 1.6 / `--measure: 65ch` on every reply.
* `font-variant-numeric: tabular-nums` on trace durations, character counter, source chip and
  list markers, so times and reference ids do not jitter.

Licences: Inter — SIL Open Font License 1.1 · Newsreader — SIL OFL 1.1 · Noto Sans Bengali —
SIL OFL 1.1. All three permit bundling and web embedding; none is a brand asset of another
product, and the logo mark is the same hand-drawn SVG this project has always used.

---

## 4. Layout, texture, motion

* Warm paper theme kept; grain at 4.5 % light / 5 % dark (`--grain-opacity`), fixed, never
  intercepts input.
* Radii from tokens: 10 / 16 / 22 / 24 px; composer uses the 24 px one.
* Spacing scale extended to 8 steps (`--sp-1 … --sp-8`) plus `--tap: 44px`.
* Shadows are layered token stacks (`--shadow-1/2/lift` + inset highlight), no hard borders
  used as decoration.
* **Composer focus is one ring now**: `outline-style: none` and a single 3 px accent
  box-shadow at 55 %. Measured: `{"composerOutlineStyle":"none","textareaOutline":"none"}`
  with the ring present in the box-shadow — the old double outline is gone.
* Composer floats on a soft shadow, auto-grows to 160 px, and the counter appears only at
  900+ characters.
* Messages: assistant replies are open text with a small avatar; `1.` / `-` blocks render as
  real `<ol>` / `<ul>` (screenshot 05); quick replies render under the last message only.
* Welcome: four cards from the most-asked topics, each with a drawn icon.
* Motion: message-in rises 8 px and fades (was 14 px + scale), words fade in while streaming
  without reflow, chips lift on hover, buttons press to 0.98, theme cross-fades 200 ms.
  Everything animated is `transform`/`opacity`, except the theme fade, which is colour.
* **Reduced motion** collapses every decorative animation to 1 ms. Measured under
  `prefers-reduced-motion: reduce`: `{"msgAnimation":"0.001s","chipTransition":"0.001s"}`.

---

## 5. Error states

`describeFailure()` already produced specific copy per code; UI-2 turns it into a card:

* a **title** specific to the cause ("Something went wrong on our side", "That's a lot of
  messages at once", "This chat session has ended", "A security check blocked that send", …);
* the explanation sentence;
* **Retry this message**, which re-sends the same text through the existing retry path;
* **Talk to a human** once failures repeat (`failureCount >= 2`) or the session is dead —
  the person no longer has to hunt for the header button;
* the raw error code in small print for support (`error code server_error`).

Screenshot `07-error-state.png` shows two failed turns: the second one offers the human link.

---

## 6. Accessibility and responsive — measured

```
contrast (WCAG relative luminance, computed in the browser)
  light  body 13.30 · card 14.72 · secondary 8.16 · muted 5.37 · muted-on-chip 5.05
         accent 4.93 · link 6.83 · error 5.56 · on-accent-fill 5.28
  dark   body 13.88 · card 12.58 · secondary 9.40 · muted 6.22 · muted-on-chip 5.05
         accent 5.63 · link 6.25 · error 5.39 · on-accent-fill 5.93
  → lowest pair in either theme: 4.93 (AA normal text needs 4.5, large 3.0)

touch targets at 360 px: 9 controls, none under 44×44, min height 44
overflow at 360 px: 0 px    at 768 px: 0 px    at 1280 px: 0 px
steps panel: <button aria-expanded aria-controls>, reachable by Tab, opens with Enter
streamed reply announcement: role="log" aria-live="off" for the list, plus one
  visually-hidden aria-live="polite" aria-atomic region that receives the finished reply
RTL: Arabic message — direction: rtl, aligned right, overflow 0 at 360 px and 1280 px
```

Why `aria-live="off"` on the log: with the whole log live, a screen reader re-announces the
message on every streamed token. The finished reply is announced once, whole, from the hidden
polite region — same information, without the stutter. This is a deliberate deviation from
the literal "aria-live on the log" wording and is the behaviour that satisfies the intent.

---

## 7. Visual tests

`scripts/dev/ui-shots.mjs` drives the real app (Chromium, 2× DPR, light and dark, 360 / 768 /
1280) and writes `docs/agent-upgrade/ui2-shots/*.png` plus `shots.json` with the measured
facts for that run. It also asserts nothing by eye: it reads the label, the phase count, the
entry id, the error title and the human-link count out of the DOM.

Captured states: welcome · short chat · thinking (collapsed) · thinking (expanded, no steps
yet) · "How I answered" open · long answer with a numbered list and source chip · error ·
dark · mobile 360 light + dark · tablet 768 · RTL 1280 · RTL 360.

---

## 8. Verification, pasted

```
$ npx tsc --noEmit
(no output)

$ npx vitest run
 Test Files  34 passed (34)
      Tests  564 passed (564)        # 548 before this phase + 16 new UI tests

$ npm run eval
overall: 100.0% of 260 turns · 64 cases · 0 must-never failures
PASS

$ npm run build
✓ Compiled successfully
○  (Static)   prerendered as static content
ƒ  (Dynamic)  server-rendered on demand

$ node scripts/dev/ui-shots.mjs https://localhost:3443 docs/agent-upgrade/ui2-shots
thinkingShownMs 406 · firstByteMs 22 · stepsListed 3 · mobileOverflow 0 · rtl.dir rtl
consoleErrors []
```

---

## 9. What I could not verify, and why

1. **A real screen reader.** I verified the DOM contract (roles, `aria-live`, `aria-expanded`,
   `aria-controls`, focus order, 44 px targets) but did not drive NVDA/JAWS/VoiceOver: none is
   installed in this sandbox. **NOT VERIFIED** — that needs a session with a real AT.
2. **60 fps.** Everything animated is `transform`/`opacity`, but I did not run a DevTools
   performance trace to prove frame timings. **NOT VERIFIED** as a measurement; the claim is
   structural (no layout-animating properties, no `will-change` abuse).
3. **Safari and Firefox.** Screenshots and measurements are Chromium (Playwright 1.65)
   only. `backdrop-filter` and `color-mix()` are used in the header; both are supported in
   current Safari/Firefox, but I did not render there. **NOT VERIFIED.**
4. **Bengali and Urdu typography in situ.** Bengali is wired (`lang="bn"`, Noto Sans Bengali,
   correct fallbacks) and the font is confirmed loaded, but the app has no Bengali reply text
   yet (R4), so no screenshot shows Bengali *content*. Urdu would use the Arabic chain, which
   I did not exercise at all.
5. **The live "thinking with steps" state.** The engine sends `steps` and the first token
   together, so there is no window in which steps exist but text does not. The app therefore
   shows the label without a step list while waiting — it does not invent steps to fill the
   gap. The screenshot of the expanded state (`03b`) shows exactly that, and the step list
   with ticks lives in the post-reply panel (`04`).
6. **The thinking screenshots use 900 ms of browser-side network latency** added by
   Playwright's route handler, because this engine answers in ~25 ms and the UI is required
   to show nothing under 300 ms. The app itself adds no delay.
