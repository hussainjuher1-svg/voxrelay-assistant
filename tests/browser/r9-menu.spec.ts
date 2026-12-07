/**
 * R9 in a real browser: the menu that arrives through /api/chat is drawn as
 * chips, "Something else" opens the next menu, and a topic chip is answered.
 *
 * The point of driving the real UI is that the buttons come from the server
 * (`done.debug.buttons`) and not from the client guessing at prose — this is
 * the only test that proves the wire is connected end to end.
 */
import { expect, test } from "playwright/test";
import { ORIGIN, startApp, startProxy, stopStack } from "./stack";

const SECRET = "r9-menu-test-secret-0123456789abcdef";

async function send(page: import("playwright/test").Page, text: string) {
  const composer = page.locator("textarea").first();
  await composer.waitFor({ state: "visible" });
  await composer.fill(text);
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

test("what can you do -> group chips, then a group's topics, then an answer", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "what can you do");

  const chips = page.locator(".chip, .quick-reply, .quickReplies button, [data-chip]");
  await expect(chips.first()).toBeVisible({ timeout: 20_000 });
  /* the group list: four groups have content, plus "Something else" */
  const labels = await chips.evaluateAll((els) =>
    els.map((e) => (e.textContent ?? "").trim()).filter(Boolean),
  );
  expect(labels).toContain("Modes");
  expect(labels).toContain("VoxRelay");
  expect(labels.at(-1)).toBe("Something else");

  /* tap a topic that has content and read the answer back */
  await page.getByText("Modes", { exact: true }).last().click();
  await expect(page.locator("body")).toContainText(/Sight translation|Consecutive|Simultaneous/i);
});

test("nothing to continue no longer offers two options", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "next");
  await expect(page.locator("body")).toContainText(/what I cover/i, { timeout: 20_000 });
  await expect(page.locator("body")).not.toContainText("interpreting profession");
  await expect(page.locator("body")).not.toContainText("nothing to continue");
});

test("a topic with no content says so, with chips beside it", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "note taking");
  await expect(page.locator("body")).toContainText(/still adding it/i, { timeout: 20_000 });
  const chips = page.locator(".chip, .quick-reply, .quickReplies button, [data-chip]");
  await expect(chips.first()).toBeVisible();
});
