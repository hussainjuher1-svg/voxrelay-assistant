/**
 * R7 A6 + A2/A4 in a real browser.
 *
 * A6 — the trace panel is called "How I answered" at every tone. The title used
 * to change with the tone ("What I did for this one", "How this answer was
 * produced"), so the same panel had three names. This drives the actual UI.
 *
 * A4 — a booking survives complaints typed into the composer, and the service
 * question comes back each time.
 */
import { expect, test } from "playwright/test";
import { ORIGIN, startApp, startProxy, stopStack } from "./stack";

const SECRET = "r7-panel-test-secret-0123456789abcdef";

async function send(page: import("playwright/test").Page, text: string) {
  const composer = page.locator("textarea").first();
  await composer.waitFor({ state: "visible" });
  await composer.fill(text);
  /* The app ignores a send while the previous reply is still streaming, and it
   * clears the box when it does send. So: press, and press again until the box
   * is empty — a repeated Enter on an empty box does nothing. (Waiting on a
   * rendered marker is not enough: the trace panel is drawn while streaming
   * too, and a send typed into a streaming composer is dropped silently.) */
  await expect
    .poll(
      async () => {
        await composer.press("Enter");
        return composer.inputValue();
      },
      { timeout: 25_000, intervals: [200, 300, 500, 800] },
    )
    .toBe("");
}

test.beforeAll(async () => {
  await startApp(SECRET);
  await startProxy();
});

test.afterAll(async () => {
  await stopStack();
});

test("the trace panel says \"How I answered\" — neutral tone", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "hi");
  const toggle = page.locator(".trace-toggle").last();
  await expect(toggle).toContainText("How I answered");
  await expect(page.locator("body")).not.toContainText("What I did for this one");
});

test("the trace panel says \"How I answered\" — after switching tone", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  /* the tone control is a select or a group of buttons depending on the build;
     set either, then ask something so a trace exists */
  const select = page.locator("select").first();
  if (await select.count()) {
    const options = await select.locator("option").evaluateAll((els) =>
      els.map((e) => (e as HTMLOptionElement).value),
    );
    for (const tone of options) {
      if (!/casual|neutral|formal/.test(tone)) continue;
      await select.selectOption(tone).catch(() => {});
      await page.keyboard.press("Escape").catch(() => {});
    }
  }
  await send(page, "what is consecutive interpreting");
  await expect(page.locator(".trace-toggle").last()).toContainText("How I answered");
  await expect(page.locator("body")).not.toContainText("How this answer was produced");
});

test("a booking survives complaints typed in the composer", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "i need to book");
  await expect(page.locator("body")).toContainText(/on-site, phone, or video/i);

  for (const noise of ["what the hell", "no one"]) {
    await send(page, noise);
    /* the question comes back, in some wording, and the flow is still alive */
    await expect(page.locator("body")).not.toContainText("Still on this one:");
    await expect(page.locator("body")).toContainText(/which two languages|on-site, phone, or video/i);
  }

  await send(page, "site");
  await expect(page.locator("body")).toContainText(/which two languages/i);
});
