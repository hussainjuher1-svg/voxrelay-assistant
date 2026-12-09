/**
 * R12 — is the page ALIVE, not merely correct?
 *
 * The bug this file exists for: `next dev` serves client chunks that contain
 * `eval(...)` (171 occurrences in `main-app.js`). The CSP had no
 * `'unsafe-eval'`, so the browser silently refused to execute them — the HTML
 * rendered, the CSS applied, and every single control was inert. Theme toggle,
 * Send, "Talk to a human": all dead. Over HTTP the page was 200 with 5 healthy
 * chunks, so every gate passed while the app was unusable.
 *
 * A status-code check cannot catch that, and neither can an axe audit (the DOM
 * is valid, it just has no listeners). So this spec asserts the two things that
 * actually distinguish "not broken" from "works":
 *
 *   1. hydration happened — React attached and re-rendered (proved by typing
 *      into the composer, which a server-rendered DOM cannot do);
 *   2. a real send completes and a reply comes back over the wire.
 *
 * It also covers the navigation gap found in the same pass: the two workspaces
 * were reachable only by typing their URL. A link that is not on the page does
 * not exist, so the links are asserted by clicking them.
 */
import { expect, test } from "playwright/test";
import { startApp, startProxy, stopStack } from "./stack";

const SECRET = "r12-hydration-secret-0123456789abcdefgh";

test.describe("R12 — the page is interactive, and the workspaces are reachable", () => {
  test.beforeAll(async () => {
    await startApp(SECRET);
    await startProxy();
  });

  test.afterAll(async () => {
    await stopStack();
  });

  test("hydrates: typing enables Send, which a server-rendered DOM cannot do", async ({ page }) => {
    await page.goto("/");

    /* The composer starts disabled — that is correct, not a symptom. */
    const send = page.getByRole("button", { name: /send/i });
    await expect(send).toBeDisabled();

    const box = page.getByRole("textbox");
    await box.fill("hi");

    /* Enabled only because React state changed. No hydration → still disabled. */
    await expect(send).toBeEnabled();
  });

  test("sends a message and renders the reply", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("textbox").fill("hi");
    await page.getByRole("button", { name: /send/i }).click();

    /* the user's own bubble */
    await expect(page.getByText("hi", { exact: true }).first()).toBeVisible();
    /* and an assistant reply arrived (any text, in the log) */
    const log = page.getByRole("log");
    await expect(log).toContainText(/help|appointment|interpreter|VoxRelay/i, {
      timeout: 30_000,
    });
  });

  test("the theme toggle actually changes the document theme", async ({ page }) => {
    await page.goto("/");
    const before = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.getByRole("button", { name: /theme/i }).click();
    const after = await page.evaluate(() => document.documentElement.dataset.theme);
    expect(after).not.toBe(before);
    expect(["light", "dark"]).toContain(after);
  });

  test("Talk to a human responds to a click", async ({ page }) => {
    await page.goto("/");

    /* Prove attachment before clicking. This is the same file whose first test
       is the hydration proof, and this test could still fire its click against
       a server-rendered button with no listener attached — the click lands,
       nothing happens, and the failure looks like a broken handoff. One state
       change that only React can make is enough to know the page is live. */
    const box = page.getByRole("textbox").first();
    await box.fill("x");
    await expect(page.getByRole("button", { name: /send/i })).toBeEnabled({
      timeout: 20_000,
    });
    await box.fill("");

    /* UI-4 moved the header's "Talk to a human" button to the hero entry point
       (and to the composer's escalation, and the palette). The hero's is the
       one a first-time visitor sees, so that is the one this hydrates. */
    /* Scoped to the hero entry point, which is the control this test is about.
     * A bare /talk to a human/i matches it AND the "Talk to a human" suggestion
     * card beside it — two legitimate controls with the same words, which is a
     * strict-mode violation, not a product or an accessibility problem. */
    const button = page
      .locator(".hero-entries")
      .getByRole("button", { name: /talk to a human/i });
    await expect(button).toBeVisible();
    await button.click();

    /* The handoff does NOT post a chat message — it POSTs /api/handoff and
       flips handoffState to "sent", which renders a role=status confirmation.
       The old assertion waited for text in role=log, which this flow never
       writes, so it could only ever time out. Whatever the outcome, the click
       must produce one of the two visible reactions — silence is the failure. */
    await expect(
      page.getByRole("status").filter({ hasText: /pick this up/i }),
    ).toBeVisible({ timeout: 20_000 });
  });

  test("the header links to both workspace pages, and each loads", async ({ page }) => {
    await page.goto("/");

    await page.locator('.seg-tab[href="/sight-translation"]').click();
    await expect(page).toHaveURL(/\/sight-translation$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(/sight translation/i);
    await expect(page.getByRole("textbox")).toBeVisible();

    await page.locator('.seg-tab[href="/live-notes"]').click();
    await expect(page).toHaveURL(/\/live-notes$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(/live notes/i);

    await page.locator('.seg-tab[href="/"]').click();
    await expect(page).toHaveURL(/\/$/);
  });

  test("the mic button reflects the browser's capability instead of pretending", async ({
    page,
  }) => {
    await page.goto("/");
    const slot = page.locator(".mic-slot");
    await expect(slot).toHaveCount(1);
    /* Chromium has no SpeechRecognition by default: no button at all, and the
       capability is stated in the DOM rather than guessed at. */
    const support = await slot.getAttribute("data-mic-support");
    expect(["supported", "unsupported"]).toContain(support);
    if (support === "unsupported") {
      await expect(page.locator(".btn-mic")).toHaveCount(0);
    } else {
      await expect(page.locator(".btn-mic")).toBeVisible();
    }
  });
});
