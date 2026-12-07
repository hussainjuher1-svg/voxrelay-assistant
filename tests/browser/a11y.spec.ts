/**
 * 16.10 — an accessibility gate, in a real browser.
 *
 * Labels and roles were hand-checked; nothing checked them mechanically. This
 * runs axe-core (WCAG 2.0/2.1 A and AA) against the two states a person
 * actually sees: the empty chat page, and a chat with a reply and its buttons.
 *
 * The gate fails on `serious` and `critical` findings only. `minor` and
 * `moderate` are reported in the output but do not fail the run — a colour
 * contrast nudge on a decorative element should not block a release, and
 * pretending it does is how an a11y gate gets deleted.
 */
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "playwright/test";
import { ORIGIN, startApp, startProxy, stopStack } from "./stack";

const SECRET = "a11y-test-secret-0123456789abcdefghij";

async function audit(page: import("playwright/test").Page, label: string) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const blocking = results.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical",
  );
  const report = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    nodes: v.nodes.length,
    help: v.help,
    /* which element, so a failing run is actionable instead of a mystery */
    targets: v.nodes.slice(0, 3).map((n) => n.target.join(" ")),
  }));
  // eslint-disable-next-line no-console
  console.log(`[a11y] ${label}: ${JSON.stringify(report)}`);
  expect(
    blocking.map((v) => `${v.id} (${v.impact}, ${v.nodes.length} nodes): ${v.help}`),
  ).toEqual([]);
}

test.beforeAll(async () => {
  await startApp(SECRET);
  await startProxy();
});

test.afterAll(async () => {
  await stopStack();
});

test("the empty chat page has no serious accessibility violations", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await page.locator("textarea").first().waitFor({ state: "visible" });
  await audit(page, "empty");
});

test("a conversation with a reply and buttons has none either", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  const composer = page.locator("textarea").first();
  await composer.waitFor({ state: "visible" });
  await composer.fill("what can you do");
  await expect
    .poll(
      async () => {
        await composer.press("Enter");
        return composer.inputValue();
      },
      { timeout: 25_000, intervals: [200, 300, 500, 800] },
    )
    .toBe("");

  const chips = page.locator(".chip, .quick-reply, .quickReplies button, [data-chip]");
  await expect(chips.first()).toBeVisible({ timeout: 20_000 });
  await audit(page, "conversation");
});
