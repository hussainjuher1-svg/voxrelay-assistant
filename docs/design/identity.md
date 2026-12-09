# VoxRelay — visual identity

> **The idea: warm clay and paper. A quiet room where two languages meet.**

Everything here is original to VoxRelay. The *feel* — unhurried, warm, high-craft,
conversational — is deliberate and borrowed from nowhere in particular. No other
product's logo, wordmark, glyph, name or proprietary typeface is used or
imitated, and nothing in this document was traced or derived from another
product's assets.

---

## 1. The idea in one paragraph

Two people who do not share a language sit down with a third person between
them. That room is the product: paper on the table, a clay mug, the floor-to-
ceiling patience of someone whose whole job is to make sure the words land.
The interface is that room, not a dashboard. Paper is warm — never grey, never
blue-white. Clay is the only saturated thing on the page, and it appears only
where a person must act. Typography carries the calm: a serif tall enough to
lean back into, and a sans small enough to disappear.

**Five adjectives:** *warm · composed · legible · tactile · unhurried.*

**Five anti-adjectives:** *clinical · glossy · chatty · neon · busy.*

---

## 2. Do and don't

| Do | Don't |
|---|---|
| Let the page breathe. Whitespace is the product's confidence. | Fill empty space with decoration, statistics, or "AI" flourishes. |
| Keep clay for **one** thing per screen: the action a person should take. | Use clay as emphasis for ordinary text, headings, or icons. |
| Set headings in the serif at a generous size and weight 400–500. | Set body copy in the serif; it is tiring at 16px in long replies. |
| Use paper text as the substrate for every surface, including dark. | Use pure white surfaces or blue-black dark mode. They read as generic. |
| Show sources in sage, quietly, with a book icon. | Make a citation louder than the answer it supports. |
| Reserve red for medical danger and refusals. Nothing else is red. | Use red for validation errors on a form; use ochre instead. |
| Draw the logo from two speech arcs that hand off to each other. | Use an asterisk, a starburst, a sparkle, or any "AI" glyph. |
| Animate transform and opacity, slowly, and stop under reduced motion. | Animate colour, height, blur, or anything that reflows text. |
| Show a small "Sample content" badge while content is sample. | Explain the architecture ("local rules engine") in the product UI. |

---

## 3. Palette

Warm paper neutrals, one signature accent, one quiet second accent. Every value
below is a CSS token in `src/app/globals.css`; nothing is hard-coded in a
component.

### Light — paper

| Token | Value | Use |
|---|---|---|
| `--paper-0` | `#FBF9F3` | raised surface: cards, composer, sheets |
| `--paper-1` | `#F4F0E6` | page background |
| `--paper-2` | `#EAE4D6` | sunken, hover, selected row |
| `--paper-3` | `#DED6C4` | dense separators, disabled fill |
| `--ink-0` | `#1F1B16` | primary text |
| `--ink-1` | `#433D34` | body text on paper-0 |
| `--ink-2` | `#5E574C` | secondary text, labels |
| `--ink-3` | `#8B8374` | muted: timestamps, placeholders |
| `--border` | `rgb(31 27 22 / 0.10)` | default hairline |
| `--border-strong` | `rgb(31 27 22 / 0.16)` | focused or elevated edges |

### Identity accent — clay

| Token | Value | Use |
|---|---|---|
| `--clay-50` | `#FBF0EA` | faintest wash |
| `--clay-100` | `#F1DDD2` | user bubble, selected chip, syntax highlight |
| `--clay-200` | `#E6C4B2` | tinted border |
| `--clay-300` | `#D9A48A` | decorative only — never text |
| `--clay-400` | `#CE8465` | dark-theme accent, decorative |
| `--clay-500` | `#B5552F` | **signature**: primary button, focus ring, links |
| `--clay-600` | `#9C4827` | hover |
| `--clay-700` | `#8F4229` | pressed, small text on tint |
| `--clay-800` | `#6B3220` | text on clay-100 |
| `--clay-900` | `#462116` | deepest |

### Second accent — sage (sources, term cards, success)

| Token | Value | Use |
|---|---|---|
| `--sage-100` | `#E6EAE2` | source chip background |
| `--sage-300` | `#A9B5A1` | borders on sage surfaces |
| `--sage-500` | `#6F7F6A` | source chips, term card rule, success |
| `--sage-700` | `#53604F` | sage text that must pass AA on paper |

### Semantic

| Token | Value | Use |
|---|---|---|
| `--warn-500` | `#B7791F` | form validation, "not reviewed yet" |
| `--error-500` | `#B3402F` | medical danger, refusals, destructive |
| `--error-100` | `#F6E2DE` | error surface tint |

### Dark — warm, never blue

| Token | Value |
|---|---|
| `--paper-0` | `#2B2723` (raised) |
| `--paper-1` | `#1C1A17` (page) |
| `--paper-2` | `#26231F` (sunken) |
| `--ink-0` | `#ECE6DA` |
| `--ink-1` | `#D8D0C2` |
| `--ink-2` | `#B3A997` |
| `--ink-3` | `#8A8073` |
| accent | `#E07A55` (clay-400, lifted for contrast on dark) |
| `--border` | `rgb(244 240 230 / 0.12)` |

### High contrast

Paper/ink at maximum separation (`#FFFFFF` / `#12100D`), accent darkened to
`#8F4229`, borders at 28%, no grain, no blur, no shadow — outlined instead.

### Why clay, and why `#B5552F`

A deep teal would have been the safe "clinical trust" choice, and it is what
every health product picks. Clay is warmer, and warmth is the entire point: this
is a product about people being understood, not about medical authority. Clay
also does something useful — it is the only hue in the UI that reads as *human
action*, so a single button in clay is unmistakable on a page of paper.

The exact value came from contrast, not taste, and it changed once the
measurement was done properly.

`#C4623E` was the first candidate and it looked right. It is **3.92:1** against
white, which passes AA *large text* (3:1) and fails **AA body text (4.5:1)** — and
a button label is body text: the Send button sets 14–16px semibold, and WCAG only
counts text as "large" at ≥24px, or ≥18.66px when bold. So the accent that looked
best on paper would have shipped the product's most important control below AA.

`#B5552F` measures **4.71:1** with the button's `#FFFAF6` label and **4.63:1** as
text on the raised surface. That is the shipped value. Both variants are in
`docs/design/palette-ab.png` for comparison; the difference is visible mainly in
the Send button, which is precisely where it matters.

Clay-500 is used for fills and focus rings (3:1 is the requirement there);
body-sized *links* use `--clay-700` (`#8F4229`), which reaches 6.9:1.

---

## 4. Typography

| Role | Family | Licence | Why |
|---|---|---|---|
| Display, hero, headings, term names | **Newsreader** (variable, opsz 6–72) | SIL OFL 1.1 | A screen-first serif with a real optical-size axis: at 48px it is airy and calm, at 20px it stays crisp. Less mannered than Fraunces (which gets cute at small sizes) and warmer than Source Serif. |
| UI and body | **Inter** (variable) | SIL OFL 1.1 | Excellent at 16–17px, tabular figures, and no colour cast of its own, so it disappears under the serif. |
| Bengali headings | **Noto Serif Bengali** | SIL OFL 1.1 | Serif parity with Newsreader; correct conjunct rendering. |
| Bengali body | **Hind Siliguri** | SIL OFL 1.1 | Open counters and generous vertical metrics — Bengali needs more line-height than Latin, and Hind tolerates it. |
| Arabic | **Noto Naskh Arabic** | SIL OFL 1.1 | Naskh is the readable book hand, not a display face; correct mark positioning for harakat. |

All five are **SIL Open Font License 1.1** — free for commercial use,
redistribution and self-hosting, which is why the files live in
`node_modules/@fontsource*` and are served from our own origin.

### How they are loaded

Self-hosted through `@fontsource` packages imported in `src/styles/fonts.ts`,
*not* `next/font/google`. That is a deliberate divergence from the brief:
`next/font/google` downloads at **build** time, and this project must build in
environments with no route to `fonts.googleapis.com` (CI, this sandbox, any
air-gapped review box). A build that needs Google to succeed is a build that
fails for reasons unrelated to our code.

What we keep from the brief: `font-display: swap` (set by `@fontsource`),
`size-adjust`-tuned fallbacks, and one variable per role. What we lose: the
automatic metric-override generation. The fallback stacks are tuned by hand
below, and the visual result is stable because the primary faces are served
from the same origin as the HTML.

```
--font-serif:  Newsreader, "Source Serif 4", Georgia, "Noto Serif Bengali", serif
--font-sans:   Inter, "Instrument Sans", -apple-system, system-ui, sans-serif
--font-bn-serif: "Noto Serif Bengali", Newsreader, serif
--font-bn-sans:  "Hind Siliguri", Inter, sans-serif
--font-ar:       "Noto Naskh Arabic", "Geeza Pro", serif
```

### Scale (fluid, `clamp`)

| Token | Value | Use |
|---|---|---|
| `--fs-hero` | `clamp(2.25rem, 1.6rem + 2.6vw, 3.5rem)` | hero greeting |
| `--fs-h1` | `clamp(1.75rem, 1.4rem + 1.4vw, 2.25rem)` | page titles |
| `--fs-h2` | `clamp(1.25rem, 1.1rem + 0.6vw, 1.5rem)` | section, card titles |
| `--fs-lead` | `1.0625rem` (17px) | reply body |
| `--fs-body` | `1rem` (16px) | UI text |
| `--fs-sm` | `0.875rem` (14px) | labels, chips |
| `--fs-xs` | `0.8125rem` (13px) | timestamps, footer |

Body line-height **1.6**; reply measure **65ch**; headings **1.15**. Numerals in
times and reference ids are `font-variant-numeric: tabular-nums` so a table of
appointment times never shimmers.

---

## 5. Logo

**The mark: two speech arcs, offset.**

Two open circular strokes with round caps, leaning the same way and overlapping
slightly — one voice handing off to the next. Drawn in ink and clay so the handoff
itself is the colour decision, and the mark reads as one object rather than two
parentheses.

It is deliberately **not** a burst, a starburst, an asterisk, a sparkle, or any
radially symmetric "AI" glyph. Two earlier attempts were rejected on evidence:

| attempt | why it failed |
|---|---|
| two arcs facing each other | read as `( )` — punctuation, not voices |
| interlocking chain links | strong at 128px, **turned to mush at 16px** |

The shipped version shortens its arc span and thickens its stroke below 24px, so
16px stays legible. Proven at every size in `docs/design/logo-sizes.png` (light
and dark) and `logo-small-sizes.png` (the three rejected candidates beside it).

Assets in `public/icons/`: `logo-mark.svg`, `logo-mark-dark.svg`,
`logo-mark-16.svg`, `logo-mark-512.svg`, `favicon.svg`, `icon-192.{svg,png}`,
`icon-512.{svg,png}`, `apple-touch-icon.png`, `favicon-32.png`.
`src/app/icon.svg` and `src/app/apple-icon.png` are Next's file conventions, so
the tab and the home-screen icon need no metadata.

**The wordmark:** "Vox" in `--text`, "Relay" in `--clay-500`, set in Newsreader
500 with `-0.01em` tracking at `font-optical-sizing: auto`. Two halves because the
name means two things — *Vox* speaks, *Relay* carries — and splitting them is the
whole identity in one decision.

Reproduce either with `src/components/brand/logo.tsx` (`<LogoMark size={24} />`,
`<Wordmark size="sm" />`). The mark is inline SVG rather than an `<img>` so the
ink arc inherits `currentColor` while the clay arc stays clay.

## 6. Voice

Warm, direct, plain. Short sentences. No exclamation marks. Never hedge with
"as an AI". Never explain the architecture. Three tones, matching the three
tones the bot already uses:

**Confirmed / approved** — calm, factual, complete.
> "English, Bengali and Arabic interpreters are confirmed for this clinic."
> "That's booked for Thursday at 9:30. You'll get a message when someone is assigned."

**Informational / quoted** — attribute, don't assert.
> "The MedlinePlus entry on penicillin allergy describes a rash, hives or swelling."
> "From the clinic's booking guide: 24 hours' notice."

**Risk / action required** — imperative, first person, no softening.
> "Call an ambulance now. This is an emergency."
> "I can't advise on that dose. Ask the pharmacist before you take it."

Never: "Oops!", "Great question!", "I'm just an AI", "Please be advised that".
For a refusal, name the thing we will not do and the person who can help, in one
breath.

## 7. The header contract (and why it failed once)

The header is `grid-template-columns: auto minmax(0, 1fr) auto`: brand, tabs,
actions. The first version gave the tab row `overflow-x: auto` "so a tight row
would just scroll" — and the screenshot came back reading `ssistant … Live nc`.
That is the failure mode of silent scroll: no affordance, no scrollbar, and the
first and last glyph of the three links that say where you are eaten by a
container nobody can see.

The rule now, in order of what yields:

1. the search button loses its word and keeps the `⌘K` hint (1280px);
2. the tab padding tightens (1100px), then the tab font drops a step (940px);
3. the handoff button becomes its icon (940px);
4. the tab **labels** switch to their short forms — Sight, Notes (720px) — while
   the long label stays the accessible name;
5. below 480px the header becomes **two rows**: brand and controls on top, the
   tab pill centred underneath.

Nothing in that list clips text. `docs/design/header-1280-640-360.png` is a
to-scale drawing of all three cases (there is no browser in this sandbox; the
Playwright spec asserts the same geometry at runtime), and
`tests/browser/ui3-hero.spec.ts` checks at 1280/1024/900/768/640/360 that the
nav's `scrollWidth` equals its `clientWidth` and that every tab box sits inside
the nav box.

## 8. The fact strip

The hero used to print `• SAMPLE CONTENT` under the value line — a warning about
the product, on the product's front door, in the largest quiet space on the page.
It now prints what the service actually is:

> **74** Languages · Deterministic engine

Both halves are derived per request (`src/app/page.tsx`, `heroFacts()`): the
count is `allLanguages().length` from `data/languages.yaml`, and the engine is
read off `getLLMProvider().name`, so a deployment with a real provider says
"LLM engine" with no copy edit. The honest qualifier — *3 confirmed now, 71
available on request* — rides in the `title` and in a visually-hidden span, so
the big number is never a claim the service does not meet. If either lookup
throws, the strip is omitted; a guessed number is worse than a missing one.

The `NEXT_PUBLIC_SAMPLE_CONTENT` flag still governs the small "Sample content"
qualifier that sits at the end of the strip while the content is sample. It is
now a qualifier, not the headline.
