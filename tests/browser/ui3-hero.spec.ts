/**
 * UI-3 — the hero, the palette and the bugs the brief named, in a real browser.
 *
 * Everything here is a property a status code cannot see: whether a tooltip is
 * clipped, whether the header wraps, whether the hero actually gives way to the
 * chat, whether a theme change repaints. jsdom has no layout engine, so these
 * assertions belong here and nowhere else.
 *
 * They are also written to be readable as the acceptance criteria: each test
 * name is a sentence about the product, not about a selector.
 */
import { expect, test, type Locator, type Page } from "playwright/test";
import { startApp, startProxy, stopStack } from "./stack";

const SECRET = "ui3-hero-secret-0123456789abcdefghij";

/**
 * Choose an option in the settings sheet.
 *
 * The <input type="radio"> is 1x1 and clipped by CSS on purpose (SettingsSheet
 * styles the label, not the input), so Playwright can locate it by role and
 * name — it resolves the locator — but it refuses to click it:
 *
 *   locator resolved to <input type="radio" value="dark" name="theme"/>
 *   element is visible, enabled and stable
 *   element is outside of the viewport
 *
 * A user never clicks that element either; they click the label around it.
 *
 * The filter is keyed on the label's own visible text rather than on `has:`,
 * because `has` takes a locator rooted INSIDE the candidate and a sheet-rooted
 * locator matches nothing — which is how this helper first burned a 90s timeout
 * instead of failing with a reason.
 */
async function pickRadio(sheet: Locator, name: string | RegExp) {
  await sheet
    .locator("label.sheet-option")
    .filter({ hasText: name })
    .first()
    .click();
  await expect(sheet.getByRole("radio", { name })).toBeChecked();
}

/**
 * UI-4 removed the settings gear from the header. The sheet is still there and
 * still the only place the three themes are chosen — it is reached through the
 * command palette (Ctrl-K / Command-K), which is also where "Open settings" and
 * "Talk to a human" live now.
 *
 * These specs were written against the gear, and they had never executed in CI
 * (an earlier step failed first, every single run), so the staleness stayed
 * invisible until the run that finally reached them. The product decision
 * stands; the specs follow it.
 */
/**
 * Wait until React has attached.
 *
 * Every failure this suite produced was an actionability problem, not a wrong
 * prediction: a keypress or a click before hydration is dispatched to a DOM
 * that has no listeners yet, so nothing happens and Playwright then waits out
 * its whole timeout for a result that was never going to arrive. The repo's
 * own hydration spec proves attachment the way a user would — typing enables
 * Send, which the server-rendered DOM cannot do.
 */
async function hydrated(page: Page) {
  await page.goto("/");
  const box = page.getByRole("textbox").first();
  await box.fill("x");
  await expect(page.getByRole("button", { name: /send/i })).toBeEnabled({
    timeout: 20_000,
  });
  await box.fill("");
}

/**
 * UI-4 removed the settings gear from the header. The sheet is still the only
 * place the three themes are chosen, and it is reached through the command
 * palette (Ctrl/Cmd-K), where "Open settings" and "Talk to a human" live now.
 */
async function openSettings(page: Page) {
  await hydrated(page);
  /* Control on CI's Linux Chromium; Command on a developer's Mac. The binding
     accepts either, so the helper does too rather than failing on the machine
     it happens to run on. */
  await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  const palette = page.locator("[role=dialog]").first();
  await expect(palette).toBeVisible();
  await palette.getByText(/open settings/i).click();
  await expect(page.locator(".settings-sheet")).toBeVisible();
}

test.describe("UI-3 — the first impression", () => {
  test.beforeAll(async () => {
    await startApp(SECRET);
    await startProxy();
  });

  test.afterAll(async () => {
    await stopStack();
  });

  test("the hero shows a greeting, a composer, suggestion cards and entry points", async ({
    page,
  }) => {
    await page.goto("/");

    /* the greeting arrives after mount (the user's clock, not the server's) */
    await expect(page.locator(".hero-greeting")).toContainText(
      /good (morning|afternoon|evening)|still here/i,
      { timeout: 10_000 },
    );

    /* the composer is the hero's, and it is the same element that will dock */
    const composer = page.locator(".hero .chat-composer");
    await expect(composer).toBeVisible();

    /* 4-6 suggestion cards, each with a title and a hint */
    const tiles = page.locator(".suggestion-tile");
    const count = await tiles.count();
    expect(count).toBeGreaterThanOrEqual(4);
    expect(count).toBeLessThanOrEqual(6);
    for (let i = 0; i < count; i++) {
      await expect(tiles.nth(i).locator(".suggestion-tile-title")).not.toBeEmpty();
      await expect(tiles.nth(i).locator(".suggestion-tile-hint")).not.toBeEmpty();
    }

    /* the four primary entry points */
    await expect(page.locator(".entry-point")).toHaveCount(4);
  });

  test("no suggestion card truncates its title", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".suggestion-tile").first()).toBeVisible();

    /* A title that is ellipsised has failed at the card's only job. Compare the
       rendered width against the element's scroll width — clipping shows up as
       scrollWidth > clientWidth. */
    const overflow = await page.locator(".suggestion-tile-title").evaluateAll((nodes) =>
      nodes
        .map((n) => ({
          text: (n.textContent ?? "").slice(0, 40),
          clipped: n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1,
        }))
        .filter((r) => r.clipped),
    );
    expect(overflow).toEqual([]);
  });

  test("the greeting is the largest thing on the page, and it is the serif", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator(".hero-greeting")).toBeVisible();
    const size = await page
      .locator(".hero-greeting")
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    const body = await page
      .locator(".hero-value")
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(size).toBeGreaterThan(body * 2);

    const family = await page
      .locator(".hero-greeting")
      .evaluate((el) => getComputedStyle(el).fontFamily);
    expect(family.toLowerCase()).toContain("newsreader");
  });

  test("the first message collapses the hero into the chat, keeping one composer", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("textbox").fill("hi");
    await page.getByRole("button", { name: /send/i }).click();

    await expect(page.locator(".hero")).toHaveCount(0, { timeout: 20_000 });
    await expect(page.locator(".chat-main")).toHaveCount(1);

    /* exactly one textarea on the page — the hero's did not leave a duplicate */
    await expect(page.getByRole("textbox")).toHaveCount(1);
    /* and it is docked, not floating in the middle */
    const box = await page.locator(".composer-wrap").boundingBox();
    const viewport = page.viewportSize()!;
    expect(box!.y).toBeGreaterThan(viewport.height * 0.5);
  });

  test("the quick-reply chips render under the last message, never in the header", async ({
    page,
  }) => {
    await page.goto("/");
    /* a question whose answer offers follow-ups */
    await page.getByRole("textbox").fill("what languages do you support?");
    await page.getByRole("button", { name: /send/i }).click();

    const chips = page.locator(".quick-replies .chip");
    await expect(chips.first()).toBeVisible({ timeout: 30_000 });

    /* the bug: chips appeared in the header. Assert by geometry, not by class:
       the header's bottom edge must be above every chip. */
    const header = await page.locator(".site-header").boundingBox();
    const chipBoxes = await chips.evaluateAll((nodes) =>
      nodes.map((n) => {
        const r = n.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      }),
    );
    for (const box of chipBoxes) {
      expect(box.top).toBeGreaterThan(header!.y + header!.height);
    }

    /* And they are inside the transcript, under the last assistant message.
       This used to take a boundingBox() of role=log and compare `top` against
       it. That box can legitimately be null — the transcript is a scrolling
       region, and the role only exists once a message does — which surfaced as
       a TypeError ("Cannot read properties of null") rather than a failed
       assertion, i.e. a crash reported as a UI bug. Containment is the actual
       claim, so assert containment, in the DOM, where it cannot be null. */
    await expect(page.getByRole("log")).toHaveCount(1);
    const inTranscript = await page.evaluate(() => {
      const log = document.querySelector("[role=log]");
      const chips = Array.from(document.querySelectorAll(".quick-replies .chip"));
      return chips.map((c) => log?.contains(c) ?? false);
    });
    expect(inTranscript.length).toBe(chipBoxes.length);
    expect(inTranscript.every(Boolean)).toBe(true);
  });

  test("the dictate tooltip is never clipped, at any width", async ({ page }) => {
    for (const width of [360, 620, 768, 1280, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      const mic = page.locator(".btn-mic").first();
      await mic.waitFor({ state: "visible" });

      await mic.hover();
      const tip = page.locator(".mic-tooltip, [role='tooltip']").first();
      if ((await tip.count()) === 0) continue;

      await expect(tip).toBeVisible();
      const box = await tip.boundingBox();
      expect(box, `tooltip at ${width}px`).toBeTruthy();

      /* inside the viewport on every side — the bug was a clipped top */
      expect(box!.x, `left at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(box!.y, `top at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, `right at ${width}px`).toBeLessThanOrEqual(width + 1);
      expect(box!.y + box!.height, `bottom at ${width}px`).toBeLessThanOrEqual(900 + 1);

      /* and not covered: the element at the tooltip's centre is the tooltip */
      const onTop = await page.evaluate(
        ({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          return el?.closest(".mic-tooltip, [role='tooltip']") !== null;
        },
        { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
      );
      expect(onTop, `tooltip must be the top layer at ${width}px`).toBe(true);
    }
  });

  test("the header is one row and never wraps, at every width", async ({ page }) => {
    for (const width of [360, 768, 1280, 1920]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/");
      const header = await page.locator(".site-header").boundingBox();
      /* One row at tablet/desktop. Below 480px the header is deliberately TWO
         rows (see the 360-480px block in globals.css): one row cannot hold
         brand + three tabs + controls without clipping a glyph, and a clipped
         tab is the bug this suite exists to catch.

         The old bound here was 104px, derived from a header that also carried
         a language select, a search pill and a gear. UI-4 removed those, but
         the two-row floor (brand row + 6px gap + nav row, plus 8px padding and
         the wider tap targets in that block) is 109px — so 104 was below the
         floor of the layout it was measuring, and could only fail. The bound
         now sits above that floor and still fails on a third row. */
      expect(header!.height, `header height at ${width}px`).toBeLessThan(
        width <= 480 ? 116 : 72,
      );

      /* Brand and actions share one centre line. The NAV does not at <=480px,
         and must not: in the two-row layout the nav is grid-area "nav" with
         `justify-self: center`, i.e. a full row beneath them, with `row-gap: 6px`
         between. Measured there, brand/actions centre at ~30px and the nav row
         at ~76px — a 46px spread (CI reported 50) that is the layout working.

         This assertion was written for the one-row header and never ran, so it
         has been claiming the opposite of what the CSS does. Scoping it to the
         widths where one row is the contract keeps the original claim — nothing
         drifts off the centre line — and stops it from contradicting the
         two-row decision. */
      const rowOf = width <= 480 ? ["a.brand", ".header-actions"] : [
        "a.brand",
        ".seg-nav",
        ".header-actions",
      ];
      const centres: number[] = [];
      for (const sel of rowOf) {
        const b = await page.locator(sel).first().boundingBox();
        if (b) centres.push(b.y + b.height / 2);
      }
      expect(Math.max(...centres) - Math.min(...centres)).toBeLessThan(12);
    }
  });

  test("the hero is a greeting, one line, and the composer — nothing else", async ({
    page,
  }) => {
    await page.goto("/");
    /* the old subtitle explained the architecture in the header */
    await expect(page.locator(".chat-sub, .ws-sub")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/rules engine/i);

    /* UI-4 spec change, deliberate: the fact strip ("74 Languages ·
       Deterministic engine · SAMPLE CONTENT") is gone.
     *
     * It replaced a worse thing — a "SAMPLE CONTENT" warning on the product's
     * front door — but it was still a row of provenance sitting between the
     * greeting and the box you type in, and it restated what the footer's
     * Privacy disclosure already covers. Decluttering the header on the same
     * pass and leaving a three-fact strip in the hero would have moved the
     * clutter down 120px, not removed it.
     *
     * What has to stay true is what a first-time visitor needs: the greeting,
     * ONE line saying what they can ask, and somewhere to type. The engine
     * name and the language count live on /about and in the footer. */
    await expect(page.locator(".fact-strip")).toHaveCount(0);
    await expect(page.locator(".hero-brand")).toHaveCount(0);

    const value = page.locator(".hero-value");
    await expect(value).toBeVisible();
    const line = (await value.innerText()).trim();
    expect(line, "one line, not a paragraph").toBe(
      "Ask about booking, languages, or medical interpreting.",
    );
    expect(line.split(/\n/).length).toBe(1);

    /* the greeting is the h1, and the duplicate logo above it is gone */
    await expect(page.locator("#hero-greeting")).toBeVisible();
    await expect(page.locator(".hero-composer").locator("textarea, input").first())
      .toBeVisible();
  });

  test("the three nav tabs are fully visible and never scroll away", async ({
    page,
  }) => {
    /* The bug, verbatim from the screenshot: `ssistant … Live nc`. The nav had
       `overflow-x: auto`, so a tight row silently clipped the first and last
       glyph of the three most important links on the page. */
    for (const width of [1280, 1024, 900, 768, 640, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");

      const nav = page.locator(".seg-nav");
      const navBox = (await nav.boundingBox())!;
      const overflow = await nav.evaluate(
        (el) => el.scrollWidth - el.clientWidth,
      );
      expect(overflow, `nav scrolls at ${width}px`).toBeLessThanOrEqual(1);

      const tabs = page.locator(".seg-nav .seg-tab");
      const count = await tabs.count();
      expect(count).toBe(3);
      /* the long label is the accessible name at every width, even when the
         short one is what is painted */
      await expect(tabs.nth(1)).toHaveAccessibleName(/Sight translation/i);
      for (let i = 0; i < count; i++) {
        const tab = tabs.nth(i);
        const box = (await tab.boundingBox())!;
        /* innerText() is what the user sees at this width (long or short label) */
        const label = (await tab.innerText()).trim();
        expect(label.length, `tab ${i} has a label`).toBeGreaterThan(0);
        /* entirely inside the nav pill */
        expect(box.x, `"${label}" starts before the nav at ${width}px`)
          .toBeGreaterThanOrEqual(navBox.x - 0.5);
        expect(
          box.x + box.width,
          `"${label}" ends after the nav at ${width}px`,
        ).toBeLessThanOrEqual(navBox.x + navBox.width + 0.5);
        /* and the text inside the tab is not itself ellipsised */
        const clipped = await tab.evaluate(
          (el) => el.scrollWidth - el.clientWidth,
        );
        expect(clipped, `"${label}" text clipped at ${width}px`).toBeLessThanOrEqual(1);
      }
    }
  });

  test("the search control is a binding, not a button, and the cards are above the fold", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    /* UI-4 removed the ⌘K pill entirely, not just its label. The binding is the
       only way in now, so there is no button to look at — the thing to assert is
       that the shortcut still opens the palette. */
    await expect(page.getByRole("button", { name: /search and commands/i })).toHaveCount(0);
    await page.keyboard.press("Control+k");
    await expect(page.locator("[role=dialog]").first()).toBeVisible();
    await page.keyboard.press("Escape");

    /* the whole point of tightening the hero: a first-time visitor sees the
       suggestions without scrolling */
    const tiles = page.locator(".suggestion-tile");
    const n = await tiles.count();
    expect(n).toBeGreaterThanOrEqual(4);
    for (let i = 0; i < n; i++) {
      const box = (await tiles.nth(i).boundingBox())!;
      expect(box.y + box.height, `tile ${i} below the fold`).toBeLessThanOrEqual(800);
    }
    const entries = page.locator(".entry-point");
    const firstEntry = (await entries.first().boundingBox())!;
    expect(firstEntry.y, "entry points below the fold").toBeLessThanOrEqual(800);
  });

  test("all three themes repaint, and each is reachable from the settings sheet", async ({
    page,
  }) => {
    await openSettings(page);
    const sheet = page.locator(".settings-sheet");

    const bg = () =>
      page.evaluate(() => getComputedStyle(document.body).backgroundColor);

    const light = await bg();

    await pickRadio(sheet, /dark/i);
    await expect.poll(bg).not.toBe(light);
    const dark = await bg();
    expect(dark).not.toBe(light);

    await pickRadio(sheet, /high contrast/i);
    /* Wait for the ATTRIBUTE, not for the colour to change. The dark -> high
       contrast transition goes through the same light paper twice (an empty
       frame mid-apply), so a poll on "not dark" can be satisfied by a repaint
       that has not happened yet — and then read dark's colour back, which is
       exactly how this reported "high contrast is rgb(28, 26, 23)". The
       attribute is the state; the colour is the consequence. */
    await expect(page.locator("html")).toHaveAttribute("data-theme", "high-contrast");
    /* White paper, not merely "different" — but read it through a poll: the
       theme swap animates, so an immediate getComputedStyle catches the
       transition mid-flight. A single read returned rgb(164, 163, 162), a grey
       that is neither theme. Polling to the settled value asserts the same
       claim and stops racing the paint. */
    await expect.poll(bg, { timeout: 10_000 }).toMatch(/rgb\(255,\s*255,\s*255\)/);

    /* Escape closes it. Focus returns to the HEADER THEME TOGGLE, not to a
       gear: the palette entry is not a persistent control, so "back to where
       you came from" means the header. */
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  });

  test("the choice survives a reload, with no flash of the wrong theme", async ({
    page,
  }) => {
    await openSettings(page);
    await pickRadio(page.locator(".settings-sheet"), /dark/i);
    await page.keyboard.press("Escape");

    await page.reload();
    /* the boot script runs before paint, so the theme attribute is already
       set in the first frame */
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  test("text size changes the type scale but not the layout width", async ({ page }) => {
    await page.goto("/");
    const greetingSize = () =>
      page
        .locator(".hero-greeting")
        .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));

    /* the greeting only exists while the conversation is empty */
    await expect(page.locator(".hero-greeting")).toBeVisible();
    const medium = await greetingSize();

    await openSettings(page);
    await pickRadio(page.locator(".settings-sheet"), /large/i);
    await page.keyboard.press("Escape");
    await expect.poll(greetingSize).toBeGreaterThan(medium);
  });
});

test.describe("settings sheet reflects its own setting", () => {
  /* The bug: the sheet read localStorage during render and then applied the
   * choice to <html>, but nothing re-rendered it — so you could pick Dark, watch
   * the page turn dark, and still see "Match system" checked. Two states, one of
   * them lying. These are the assertions that would have caught it.
   *
   * This block used to have NO lifecycle hooks of its own. It was written to
   * rely on the previous describe's stack, but that describe's afterAll has
   * already stopped it by the time these run, so the suite depended on a
   * dead server and died with ERR_CONNECTION_REFUSED — three tests at once,
   * reported as the app being down. A block that talks to the app must own
   * the app. */
  test.beforeAll(async () => {
    await startApp(SECRET);
    await startProxy();
  });

  test.afterAll(async () => {
    await stopStack();
  });

  /* Each test here asserts the effect of a click on a control that starts
     unchecked. localStorage survives navigation within the context, so a theme
     chosen by an earlier test would leave the next one's "Match system" already
     off — the click would be a no-op and the assertion would be proving the
     test before it. */
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => localStorage.clear());
  });

  test("clicking a theme checks that radio, repaints, and persists", async ({ page }) => {
    await openSettings(page);
    const sheet = page.locator(".settings-sheet");
    await expect(sheet).toBeVisible();

    await pickRadio(sheet, "Dark");
    const dark = sheet.getByRole("radio", { name: "Dark" });
    await expect(dark).toBeChecked();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await page.evaluate(() => localStorage.getItem("voxrelay-theme"))).toBe("dark");

    // exactly one theme radio checked — a group that allows two answers is not a group
    const checkedThemes = await sheet
      .locator('input[name="theme"]:checked')
      .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
    expect(checkedThemes).toEqual(["dark"]);
  });

  test("text size and reduced motion apply and store", async ({ page }) => {
    await openSettings(page);
    const sheet = page.locator(".settings-sheet");

    await pickRadio(sheet, "Large");
    await expect(sheet.getByRole("radio", { name: "Large" })).toBeChecked();
    await expect(page.locator("html")).toHaveAttribute("data-text-size", "lg");

    await pickRadio(sheet, /reduce motion/i);
    await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
    expect(await page.evaluate(() => localStorage.getItem("voxrelay-motion"))).toBe("reduced");
  });

  test("the header's theme control follows a change made in the sheet", async ({ page }) => {
    await openSettings(page);
    await pickRadio(page.locator(".settings-sheet"), "Dark");
    /* the sheet's only close control is labelled "Done" — there is no button
       called "close", which is what this waited 90s for */
    await page.getByRole("button", { name: /done/i }).click();

    // With the sheet driving the theme, the header toggle must not be left
    // showing the old value: click it once and the page must go light, not dark.
    await page.getByRole("button", { name: /theme/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  });
});
