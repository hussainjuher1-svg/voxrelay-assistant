/**
 * UI-3 — the hero, the tokens, and the three bugs the brief named.
 *
 * These are the parts that can be checked without a browser: the logic, the
 * token contract, and the structural claims about the markup. Anything about
 * geometry (does the header wrap, does a tooltip clip) needs a layout engine and
 * lives in tests/browser/ui3-hero.spec.ts.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  dayNumber,
  greetingKey,
  heroCards,
  type HeroTopic,
} from "@/components/chat/hero-suggestions";
import { THEMES, TEXT_SIZES, themeBootScript } from "@/components/theme-store";

const CSS = readFileSync("src/styles/tokens.css", "utf8");

const TOPICS: HeroTopic[] = [
  { id: "booking", label: "Booking an interpreter", status: "has_content", groupLabel: "Booking" },
  { id: "languages", label: "Supported languages", status: "has_content", groupLabel: "Languages" },
  { id: "medical-terms", label: "Medical terms", status: "has_content", groupLabel: "Medical" },
  { id: "cancellation", label: "Cancellation policy", status: "has_content", groupLabel: "Booking" },
  { id: "note-taking", label: "Note-taking", status: "draft_only", groupLabel: "Core skills" },
  { id: "consecutive", label: "Consecutive interpreting", status: "draft_only", groupLabel: "Core skills" },
  { id: "vip", label: "VIP protocol", status: "none", groupLabel: "Booking" },
];

describe("UI-3 — hero suggestion rotation", () => {
  it("never shows a topic the bot cannot discuss", () => {
    /* `status: none` means nothing exists anywhere. A card for it is an
     * advertisement for a dead end. */
    const cards = heroCards(TOPICS, { count: 6, now: new Date("2026-12-08T10:00:00Z") });
    expect(cards.map((c) => c.id)).not.toContain("vip");
  });

  it("prefers topics that have content over drafts", () => {
    const cards = heroCards(TOPICS, { count: 4, now: new Date("2026-12-08T10:00:00Z") });
    expect(cards).toHaveLength(4);
    for (const card of cards) {
      expect(["booking", "languages", "medical-terms", "cancellation"]).toContain(card.id);
    }
  });

  it("rotates: the same six cards do not come back every day", () => {
    const seen = new Set<string>();
    for (let d = 0; d < 6; d++) {
      const now = new Date(Date.UTC(2026, 11, 1 + d, 12));
      for (const card of heroCards(TOPICS, { count: 3, now })) seen.add(card.id);
    }
    /* six consecutive days must surface more than one day's worth */
    expect(seen.size).toBeGreaterThan(3);
  });

  it("is deterministic within a day", () => {
    const morning = heroCards(TOPICS, { count: 4, now: new Date("2026-12-08T06:00:00Z") });
    const night = heroCards(TOPICS, { count: 4, now: new Date("2026-12-08T23:30:00Z") });
    expect(morning.map((c) => c.id)).toEqual(night.map((c) => c.id));
  });

  it("honours the exclude list so a card can be retired", () => {
    const all = heroCards(TOPICS, { count: 4, now: new Date("2026-12-08T10:00:00Z") });
    const without = heroCards(TOPICS, {
      count: 4,
      now: new Date("2026-12-08T10:00:00Z"),
      exclude: [all[0].id],
    });
    expect(without.map((c) => c.id)).not.toContain(all[0].id);
  });

  it("gives every card a title, a hint and a question to send", () => {
    for (const card of heroCards(TOPICS, { count: 6 })) {
      expect(card.title.length).toBeGreaterThan(2);
      expect(card.hint.length).toBeGreaterThan(2);
      expect(card.ask).toMatch(/[?.]$/);
    }
  });

  it("survives an empty registry instead of rendering nonsense", () => {
    expect(heroCards([], { count: 6 })).toEqual([]);
  });
});

describe("UI-3 — greeting by time of day", () => {
  it("changes four times across a day and never returns a blank", () => {
    const at = (h: number) => greetingKey(new Date(2026, 11, 8, h, 0, 0));
    expect(at(7)).toBe("morning");
    expect(at(14)).toBe("afternoon");
    expect(at(19)).toBe("evening");
    expect(at(2)).toBe("night");
    expect(new Set([at(7), at(14), at(19), at(2)]).size).toBe(4);
  });

  it("uses the LOCAL clock, so 'Good evening' matches the user's sky", () => {
    /* 23:00 UTC in a UTC+6 zone is 05:00 local — morning, not night. */
    const d = new Date(2026, 11, 8, 5, 0, 0); // constructed in local time
    expect(greetingKey(d)).toBe("morning");
  });
});

describe("UI-3 — theme store and the pre-paint script", () => {
  it("knows the three themes plus 'system'", () => {
    expect([...THEMES]).toEqual(["light", "dark", "high-contrast", "system"]);
  });

  it("the boot script carries the same keys and values as the store", () => {
    const script = themeBootScript();
    for (const theme of THEMES) expect(script).toContain(`"${theme}"`);
    for (const size of TEXT_SIZES) expect(script).toContain(`"${size}"`);
    expect(script).toContain("voxrelay-theme");
    expect(script).toContain("voxrelay-text-size");
    expect(script).toContain("voxrelay-motion");
    /* it must never be able to throw into the page */
    expect(script).toMatch(/try\s*\{/);
    expect(script).toMatch(/catch/);
  });

  it("applies a data attribute, not an inline colour", () => {
    expect(themeBootScript()).toContain("documentElement.dataset.theme");
  });
});

describe("UI-3 — token contract", () => {
  it("declares all three themes, each with the semantic aliases", () => {
    expect(CSS).toMatch(/^:root,\s*\n\[data-theme="light"\]\s*\{/m);
    expect(CSS).toMatch(/\[data-theme="dark"\]\s*\{/);
    expect(CSS).toMatch(/\[data-theme="high-contrast"\]\s*\{/);
    for (const token of ["--accent:", "--text:", "--surface:", "--border:", "--focus-ring:"]) {
      expect(CSS).toContain(token);
    }
  });

  it("nothing in the app hard-codes a hex colour outside the token file", () => {
    /* The point of a design system is that a colour change is one edit. A hex
     * literal in a component is a colour nobody will remember to change. */
    const files = [
      "src/app/globals.css",
      "src/components/chat/hero.tsx",
      "src/components/settings-sheet.tsx",
      "src/components/brand/logo.tsx",
      "src/app/design/page.tsx",
    ];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      /* the brand mark's clay is allowed: an SVG asset may name its own ink */
      const allowed = file.endsWith("logo.tsx") ? /#C4623E/ : null;
      const hits = (text.match(/#[0-9a-fA-F]{6}\b/g) ?? []).filter(
        (h) => !(allowed && allowed.test(h)),
      );
      expect(hits, `${file} hard-codes ${hits.join(", ")}`).toEqual([]);
    }
  });

  it("honours prefers-reduced-motion by zeroing durations, not by hiding content", () => {
    expect(CSS).toMatch(/prefers-reduced-motion: reduce/);
    expect(CSS).toMatch(/--dur-base:\s*1ms/);
    expect(CSS).toMatch(/\[data-motion="reduced"\]/);
  });

  it("uses fluid type via clamp rather than fixed breakpoint jumps", () => {
    for (const token of ["--fs-hero", "--fs-h1", "--fs-h2"]) {
      const line = CSS.split("\n").find((l) => l.includes(`${token}:`));
      expect(line, token).toContain("clamp(");
    }
  });
});

/**
 * UI-4 — the declutter, asserted so it cannot quietly come back.
 *
 * The brief was "calm, minimalist": header is brand + three tabs + colour mode,
 * hero is greeting + one line + composer. Every element below was removed on
 * purpose, and each one had a specific reason. A test that only checked the new
 * layout would happily pass if someone re-added a fourth header control, so
 * these assert the ABSENCE, with the reason next to it.
 */
describe("UI-4 — the header and hero stay decluttered", () => {
  const CHAT = readFileSync("src/components/chat.tsx", "utf8");
  const HERO = readFileSync("src/components/chat/hero.tsx", "utf8");

  /** the JSX passed to <SiteHeader actions={...}>, and nothing else */
  const headerActions = (() => {
    const start = CHAT.indexOf("actions={");
    const end = CHAT.indexOf("<Hero", start);
    return CHAT.slice(start, end);
  })();

  it("the header carries the colour-mode toggle and nothing else", () => {
    /* colour mode is the one header control with no other home: it is a
     * preference, not an action, and it has to be reachable from every page. */
    expect(headerActions).toContain("toggleTheme");

    /* Removed, each with its home:
     *  - "Talk to a human" → the composer's own escalation
     *  - the language <select> → the footer; locale also rides in the URL
     *  - the ⌘K search pill → a keyboard binding with no chrome
     *  - the settings gear → the footer, beside Privacy
     * A button for any of these in the masthead is the toolbar we removed. */
    expect(headerActions).not.toContain("lang-select");
    expect(headerActions).not.toContain("search-btn");
    expect(headerActions).not.toContain("sendHandoff");
    expect(headerActions).not.toContain("SettingsIcon");
    expect(headerActions).not.toContain("header.human");
  });

  it("⌘K still opens the palette even though its button is gone", () => {
    /* the binding lives on the document, so deleting the pill removes the
     * advertisement and not the feature */
    expect(CHAT).toMatch(/metaKey|ctrlKey/);
    expect(CHAT).toContain("setPaletteOpen");
    expect(CHAT).toContain("\"k\"");
  });

  it("the hero has no second logo and no fact strip", () => {
    /* the header says VoxRelay in the same viewport; a second mark 30px below
     * it was the same word twice and pushed the greeting toward the fold */
    expect(HERO).not.toContain("hero-brand");
    expect(HERO).not.toContain("LogoMark");
    /* the strip restated provenance between the greeting and the composer;
     * the language count and engine name live on /about and in the footer */
    expect(HERO).not.toContain("fact-strip");
    expect(HERO).not.toContain("SAMPLE CONTENT");
  });

  it("the subtitle is one short line", () => {
    const value = /value: "([^"]+)"/.exec(CHAT)?.[1] ?? "";
    expect(value).toBe("Ask about booking, languages, or medical interpreting.");
    expect(value.length).toBeLessThanOrEqual(60);
    expect(value).not.toMatch(/\n/);
  });

  it("dictation is an icon-only button with an accessible name", () => {
    const MIC = readFileSync("src/components/chat/mic-input.tsx", "utf8");
    /* no visible word — the composer's width belongs to what you are typing */
    expect(MIC).not.toContain("mic-label");
    /* but never an unlabelled control: a glyph alone is invisible to a screen
     * reader and to anyone who does not recognise a microphone */
    expect(MIC).toContain("aria-label={label}");
    /* and the listening state is still perceivable: pulse + level meter, with
     * the pulse disabled under prefers-reduced-motion */
    expect(MIC).toContain("MicGlyph listening");
    expect(MIC).toContain("mic-meter");
  });

  it("the disclaimer under the composer is one line", () => {
    const EN = JSON.parse(readFileSync("src/i18n/messages/en.json", "utf8"));
    const notice: string = EN["footer.notice"];
    expect(notice).toBe(
      "Automated assistant — do not paste patient names or record numbers.",
    );
    expect(notice).not.toContain("\n");
    /* it still says the two things that matter: this is a bot, and what not to
     * paste. A "cleaner" one-liner that dropped either would be a regression. */
    expect(notice).toMatch(/automated|bot/i);
    expect(notice).toMatch(/patient names/i);
  });
});

/**
 * UI-4b — the footer's place in the page.
 *
 * Verified structurally rather than with a browser: Playwright's browser
 * binaries cannot be downloaded in this environment, so these assert the
 * ORDER in the rendered markup and the CSS contract that produces the layout.
 * The order is the part that was wrong — Privacy sat between the composer and
 * the cards — and order is exactly what a source-level assertion can pin.
 */
describe("UI-4b — disclaimer under the composer, Privacy at the bottom", () => {
  const CHAT_SRC = readFileSync("src/components/chat.tsx", "utf8");
  const CSS_SRC =
    readFileSync("src/app/globals.css", "utf8") + readFileSync("src/styles/tokens.css", "utf8");

  it("the disclaimer stays in the composer bundle", () => {
    const composer = CHAT_SRC.slice(
      CHAT_SRC.indexOf("const composer = ("),
      CHAT_SRC.indexOf("const footerFurniture"),
    );
    expect(composer).toContain("footer-notice");
    /* and it is NOT in the end-of-page block, because "do not paste patient
     * names" has to be read before typing, not after scrolling past cards */
    const foot = CHAT_SRC.slice(
      CHAT_SRC.indexOf("const footerFurniture"),
      CHAT_SRC.indexOf("const heroTopics"),
    );
    expect(foot).not.toContain("footer-notice");
  });

  it("Privacy and the links live in the end-of-page block, not the composer", () => {
    const composer = CHAT_SRC.slice(
      CHAT_SRC.indexOf("const composer = ("),
      CHAT_SRC.indexOf("const footerFurniture"),
    );
    expect(composer).not.toContain("footer-privacy");
    expect(composer).not.toContain("/delete-my-data");

    const foot = CHAT_SRC.slice(
      CHAT_SRC.indexOf("const footerFurniture"),
      CHAT_SRC.indexOf("const heroTopics"),
    );
    expect(foot).toContain("footer-privacy");
    expect(foot).toContain("/delete-my-data");
    expect(foot).toContain("/admin");
  });

  it("the footer renders after both branches, so it is last on the page", () => {
    /* rendered once, outside the hero/chat ternary — a second copy inside a
     * branch is how these drift apart */
    const renders = CHAT_SRC.match(/\{footerFurniture\}/g) ?? [];
    expect(renders.length).toBe(1);
    /* after the hero/chat ternary closes, and before the overlay components
     * (the palette and settings sheet are fixed-position dialogs, not page
     * content, so they come last in the tree regardless) */
    expect(CHAT_SRC.indexOf("{footerFurniture}")).toBeGreaterThan(
      CHAT_SRC.indexOf("{composer}\n        </>"),
    );
    expect(CHAT_SRC.indexOf("{footerFurniture}")).toBeLessThan(
      CHAT_SRC.indexOf("<CommandPalette"),
    );
  });

  it("the footer is flow content, never fixed, and clears the safe area", () => {
    const rule = /\.page-foot\s*\{([^}]*)\}/.exec(CSS_SRC)?.[1] ?? "";
    expect(rule).not.toMatch(/position:\s*fixed/);
    expect(rule).toMatch(/env\(safe-area-inset-bottom/);
    /* margin-top:auto is what "anchor to the bottom when the page is taller
     * than its content, otherwise follow the cards" means in a flex column */
    expect(rule).toMatch(/margin-top:\s*auto/);
  });
});
