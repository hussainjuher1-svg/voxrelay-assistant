/**
 * UI-2 "before" evidence.
 *
 * Runs the SAME screenshots against the commit this phase started from, so the
 * report's before/after pair is two builds of the same app, not a remembered
 * description. The old build has no step line, so the selectors here are only
 * the ones that exist in both.
 *
 *   node scripts/dev/ui2-before.mjs <baseUrl> <outDir>
 */
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import path from "node:path";

const base = process.argv[2] ?? "https://localhost:3445";
const outDir = process.argv[3] ?? "docs/agent-upgrade/ui2-shots/before";
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const facts = {};

async function page({ width = 1280, height = 900, dark = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    colorScheme: dark ? "dark" : "light",
    deviceScaleFactor: 2,
    ignoreHTTPSErrors: true,
  });
  const p = await ctx.newPage();
  await p.goto(base, { waitUntil: "networkidle" });
  await p.evaluate((d) => {
    localStorage.setItem("voxrelay-theme", d ? "dark" : "light");
    document.documentElement.dataset.theme = d ? "dark" : "light";
  }, dark);
  await p.waitForTimeout(150);
  return p;
}

async function send(p, text) {
  await p.locator("textarea[aria-label='Message']").fill(text);
  await p.keyboard.press("Enter");
}

async function settle(p) {
  await p.locator(".chat-composer .btn-send").waitFor({ state: "visible", timeout: 25000 });
  await p.evaluate(() => {
    const el = document.querySelector(".chat-main");
    if (el) el.scrollTop = el.scrollHeight;
  });
  await p.waitForTimeout(200);
}

const shot = async (p, name) => {
  await p.screenshot({ path: path.join(outDir, `${name}.png`), animations: "disabled" });
  console.log("shot", path.join(outDir, `${name}.png`));
};

const p1 = await page({});
await shot(p1, "01-welcome-light");
await send(p1, "What languages do you support?");
await settle(p1);
await shot(p1, "02-short-chat-light");
await send(p1, "How do I book an interpreter?");
await settle(p1);
await send(p1, "How do I book an interpreter?");
await settle(p1);
await shot(p1, "05-long-answer-list-source");
facts.beforeStepsLine = await p1.locator(".trace").count();
facts.beforePlaceholder = await p1.locator("textarea[aria-label='Message']").getAttribute("placeholder");
await p1.evaluate(() => {
  localStorage.setItem("voxrelay-theme", "dark");
  document.documentElement.dataset.theme = "dark";
});
await p1.waitForTimeout(250);
await shot(p1, "06-dark-mode");
await p1.context().close();

const pe = await page({});
await pe.route("**/api/chat", (route) =>
  route.fulfill({
    status: 500,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "internal", message: "Something went wrong on our side.", retryable: true } }),
  }),
);
await send(pe, "What is consecutive interpreting?");
await pe.locator(".msg-failed, .fail-card").last().waitFor({ state: "visible", timeout: 10000 });
await send(pe, "and simultaneous?");
await pe.waitForTimeout(500);
await shot(pe, "07-error-state");
facts.beforeErrorText = await pe.locator(".msg-failed, .fail-card").last().innerText();
facts.beforeHumanLink = await pe.locator(".msg-failed .link-btn, .fail-card .link-btn").count();
await pe.context().close();

const pm = await page({ width: 360, height: 780 });
await send(pm, "What languages do you support?");
await settle(pm);
await shot(pm, "08-mobile-360-light");
await pm.context().close();

const pr = await page({ width: 1280, height: 900 });
await send(pr, "مرحبا، هل يمكنني حجز مترجم فوري غدا؟");
await settle(pr);
await shot(pr, "10-rtl-arabic");
await pr.context().close();

console.log(JSON.stringify(facts, null, 1));
await browser.close();
