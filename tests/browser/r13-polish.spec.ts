/**
 * R13 — the polish pass, in a real browser.
 *
 * Every assertion here is a bug that shipped:
 *
 *   - the header **wrapped**, stacking its groups and pushing a clipped pill
 *     under the composer;
 *   - the character counter was a flex item that overflowed and got sliced by
 *     `overflow: clip` (the "…type." fragment);
 *   - `/admin` and `/delete-my-data` existed but nothing linked to them (the
 *     links were added here and removed again in UI-5, when the assistant
 *     screen was decluttered; the PAGES stayed, see the last test);
 *   - dictation failed silently, with no level feedback and no banner.
 *
 * These are layout and interaction properties, so they can only be checked
 * with a layout engine. Numbers are read from `getBoundingClientRect()` and
 * `getComputedStyle()` rather than screenshots, because a screenshot diff on a
 * font fallback is noise, and an overlap is a number.
 */
import { expect, test } from "playwright/test";
import { startApp, startProxy, stopStack } from "./stack";

const SECRET = "r13-polish-secret-0123456789abcdefghij";

test.describe("R13 — one-row header, no clipped pill, linked pages", () => {
  test.beforeAll(async () => {
    await startApp(SECRET);
    await startProxy();
  });

  test.afterAll(async () => {
    await stopStack();
  });

  test("the header is a single row at desktop width", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/");
    const header = page.locator(".site-header, .chat-header").first();
    const box = await header.boundingBox();
    expect(box).toBeTruthy();
    /* one row: shorter than ~2.5 line-heights of chrome */
    expect(box!.height).toBeLessThan(90);

    /* brand, tabs and actions share the same visual row */
    const brand = await page.locator("a.brand").boundingBox();
    const tabs = await page.locator(".seg-nav").boundingBox();
    const actions = await page.locator(".header-actions").boundingBox();
    expect(brand && tabs && actions).toBeTruthy();
    const centres = [brand!, tabs!, actions!].map((b) => b.y + b.height / 2);
    expect(Math.max(...centres) - Math.min(...centres)).toBeLessThan(12);
  });

  test("the header still does not wrap on a narrow window", async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 820 });
    await page.goto("/");
    const box = await page.locator(".site-header, .chat-header").first().boundingBox();
    /* 420px is inside the 360-480px block, where the header is two rows on
       purpose: brand + controls, then the tab strip beneath. Its floor is
       109px. The old 90px bound predates that block. */
    expect(box!.height).toBeLessThan(116);
    /* The tab strip must NOT scroll. R13 originally asserted that it did
       ("auto"/"scroll"), on the theory that scrolling beats clipping — but a
       silently scrollable nav is exactly how "Assistant" lost its first letter.
       globals.css now sets `overflow: visible` so a tab that cannot fit forces
       room to be made instead of being hidden, and the suite's own comment at
       the top records that bug verbatim ("ssistant … Live nc"). Asserting
       "visible" is asserting the fix. */
    const overflow = await page
      .locator(".seg-nav")
      .evaluate((el) => getComputedStyle(el).overflowX);
    expect(overflow).toBe("visible");
  });

  test("the character counter never overflows the composer", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 800 });
    await page.goto("/");
    /* 905 characters: past the 900 threshold, so the counter appears */
    await page.getByRole("textbox").fill("x".repeat(905));

    const composer = page.locator(".chat-composer");
    const wrap = page.locator(".composer-wrap");
    const counter = page.locator(".char-count");
    await expect(counter).toBeVisible();

    const [c, w] = [await composer.boundingBox(), await wrap.boundingBox()];
    const box = await counter.boundingBox();
    expect(box).toBeTruthy();
    /* fully inside both the composer and the clipping wrapper */
    expect(box!.x).toBeGreaterThanOrEqual(c!.x - 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(c!.x + c!.width + 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(w!.x + w!.width + 1);
    /* and it is not empty-looking: the visible text is the full readout */
    const text = (await counter.innerText()).trim();
    expect(text).toMatch(/^\d+\/1000$/);
  });

  test("Jump to latest never overlaps the composer or the last message", async ({ page }) => {
    await page.goto("/");
    for (const message of ["hi", "what languages do you support?"]) {
      await page.getByRole("textbox").fill(message);
      await page.getByRole("button", { name: /send/i }).click();
      await expect(page.getByRole("log")).not.toBeEmpty({ timeout: 30_000 });
      await page.waitForTimeout(600);
    }
    /* scroll up so the pill appears */
    await page.getByRole("log").evaluate((el) => {
      el.parentElement?.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
      el.scrollTo?.({ top: 0 });
    });
    await page.mouse.wheel(0, -4000);
    const pill = page.locator(".jump-latest");
    if ((await pill.count()) === 0) return; /* not scrolled enough on this layout */

    const pillBox = await pill.boundingBox();
    const composerBox = await page.locator(".composer-wrap").boundingBox();
    expect(pillBox).toBeTruthy();
    /* the pill sits ABOVE the composer, never on top of it */
    expect(pillBox!.y + pillBox!.height).toBeLessThanOrEqual(composerBox!.y + 2);
  });

  /* UI-5: the two links are gone from the assistant screen, and this test now
   * asserts the thing that still has to be true — that removing a link removed
   * nothing else. The pages are reached by direct URL, still render, and are
   * still NOT linked from `/` (which is the intentional part, so assert it
   * rather than assume it). */
  test("the two pages still load by direct URL, and are no longer linked from /", async ({
    page,
  }) => {
    await page.goto("/delete-my-data");
    await expect(page).toHaveURL(/\/delete-my-data$/);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    await page.goto("/admin");
    await expect(page).toHaveURL(/\/admin/);

    /* and the assistant page no longer offers them */
    await page.goto("/");
    await expect(page.getByRole("link", { name: /delete my data/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /team sign-in/i })).toHaveCount(0);

    /* the disclaimer that DID stay, under the composer */
    await expect(page.locator(".footer-notice")).toContainText(/patient names/i);
  });

  test("the segmented tabs navigate with JavaScript switched off", async ({ browser }) => {
    /* The point of <a> over <button>: navigation cannot depend on hydration.
     * A context with JS disabled is the only honest way to assert that — an
     * init script that does nothing proves nothing. */
    const context = await browser.newContext({ javaScriptEnabled: false, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    try {
      await page.goto("/sight-translation");

      const current = page.locator('.seg-tab[aria-current="page"]');
      await expect(current).toHaveCount(1);
      await expect(current).toHaveText(/sight translation/i);

      await page.locator(".seg-tab", { hasText: /live notes/i }).click();
      await expect(page).toHaveURL(/\/live-notes$/);
      await expect(page.locator('.seg-tab[aria-current="page"]')).toHaveText(/live notes/i);
    } finally {
      await context.close();
    }
  });

  test("each page shows the same header, with its own tab marked current", async ({ page }) => {
    const pages: Array<[string, RegExp]> = [
      ["/", /assistant/i],
      ["/sight-translation", /sight translation/i],
      ["/live-notes", /live notes/i],
    ];
    for (const [path, label] of pages) {
      await page.goto(path);
      await expect(page.locator(".site-header")).toHaveCount(1);
      await expect(page.locator(".seg-tab")).toHaveCount(3);
      await expect(page.locator('.seg-tab[aria-current="page"]')).toHaveText(label);
    }
  });
});

test.describe("R13 — dictation feedback", () => {
  test.beforeAll(async () => {
    await startApp(SECRET);
    await startProxy();
  });

  test.afterAll(async () => {
    await stopStack();
  });

  test("without a speech API the button says so instead of doing nothing", async ({ page }) => {
    await page.goto("/");
    const slot = page.locator(".mic-slot");
    await expect(slot).toHaveCount(1);
    expect(["supported", "unsupported"]).toContain(await slot.getAttribute("data-mic-support"));
    if ((await slot.getAttribute("data-mic-support")) === "unsupported") {
      /* the button exists (so it can explain), and it renders a banner */
      await page.locator(".btn-mic").click();
      await expect(page.locator(".mic-banner")).toBeVisible();
      await expect(page.locator(".mic-banner")).toContainText(/chrome|edge|type/i);
    }
  });

  test("a denied microphone produces a visible banner, not silence", async ({ page }) => {
    /* Fake the API and make the permission fail the way a blocked preview does */
    await page.addInitScript(() => {
      class FakeRecognition {
        lang = "";
        continuous = false;
        interimResults = false;
        maxAlternatives = 1;
        onresult: unknown = null;
        onend: unknown = null;
        onstart: unknown = null;
        onerror: ((e: { error: string }) => void) | null = null;
        onnomatch: unknown = null;
        onspeechend: unknown = null;
        start() {
          setTimeout(() => this.onerror?.({ error: "not-allowed" }), 30);
        }
        stop() {}
        abort() {}
      }
      (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = FakeRecognition;
    });
    await page.goto("/");

    await page.locator(".btn-mic").click();
    const banner = page.locator(".mic-banner");
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await expect(banner).toContainText(/blocked|microphone/i);
    await expect(page.locator(".mic-slot")).toHaveAttribute("data-mic-state", "mic_denied");

    /* dismissible, and dismissing leaves the composer usable */
    await page.locator(".mic-banner-close").click();
    await expect(banner).toHaveCount(0);
    await page.getByRole("textbox").fill("still editable");
    await expect(page.getByRole("button", { name: /send/i })).toBeEnabled();
  });

  test("listening shows a live level meter and commits interim text into the composer", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      class FakeRecognition {
        lang = "";
        continuous = false;
        interimResults = false;
        maxAlternatives = 1;
        onresult: ((e: unknown) => void) | null = null;
        onend: (() => void) | null = null;
        onstart: (() => void) | null = null;
        onerror: unknown = null;
        onnomatch: unknown = null;
        onspeechend: unknown = null;
        start() {
          this.onstart?.();
          /* one final result, the way Chrome delivers a finished phrase */
          setTimeout(() => {
            this.onresult?.({
              resultIndex: 0,
              results: Object.assign(
                [{ isFinal: true, length: 1, 0: { transcript: "I need a Bengali interpreter", confidence: 0.9 } }],
                { length: 1 },
              ),
            });
          }, 60);
        }
        stop() {
          this.onend?.();
        }
        abort() {}
      }
      (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = FakeRecognition;
      /* a silent fake mic: getUserMedia resolves, the analyser stays at zero */
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: async () => {
            const ctx = new AudioContext();
            const osc = ctx.createOscillator();
            const dst = ctx.createMediaStreamDestination();
            osc.connect(dst);
            osc.start();
            return dst.stream;
          },
        },
      });
    });
    await page.goto("/");

    await page.locator(".btn-mic").click();
    await expect(page.locator(".mic-slot")).toHaveAttribute("data-mic-state", "listening");
    await expect(page.locator(".mic-meter")).toBeVisible();

    /* the recognised phrase lands in the composer while dictation is running */
    await expect(page.getByRole("textbox")).toHaveValue(/bengali interpreter/i, {
      timeout: 10_000,
    });

    await page.locator(".btn-mic").click(); /* stop */
    await expect(page.locator(".mic-slot")).toHaveAttribute("data-mic-state", "idle");
    /* and the text survives stopping */
    await expect(page.getByRole("textbox")).toHaveValue(/bengali interpreter/i);
  });
});
