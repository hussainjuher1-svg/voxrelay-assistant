/**
 * Visual regression shots for the chat page (Phase UI).
 * Usage: npx tsx scripts/ui-shots.ts <before|after>
 * Requires the dev server on :3001 (see README / report).
 */
import { chromium, type Page } from "playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = process.env.SHOT_BASE ?? "http://localhost:3001";
const outDir = resolve(
  process.cwd(),
  "docs",
  "agent-upgrade",
  "screenshots",
  process.argv[2] === "after" ? "after" : "before",
);
mkdirSync(outDir, { recursive: true });

async function fresh(page: Page) {
  await page.addInitScript(() => window.localStorage.clear());
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
}

async function send(page: Page, text: string) {
  // while streaming the Stop button is showing — wait for Send to come back
  await page.waitForSelector(".btn-send", { timeout: 30000 }).catch(() => {});
  await page.fill("textarea", text);
  await page.keyboard.press("Enter");
}

async function waitForReply(
  page: Page,
  needles: string | string[],
  timeout = 30000,
) {
  const list = Array.isArray(needles) ? needles : [needles];
  await page.waitForFunction(
    (ns) => ns.some((n) => document.body.innerText.includes(n)),
    list,
    { timeout },
  );
}

async function main() {
  const browser = await chromium.launch();

  // 1) empty / welcome state — desktop 1280
  {
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await ctx.newPage();
    await fresh(page);
    await page.screenshot({ path: `${outDir}/1-empty-1280.png` });

    // 2) short chat
    await send(page, "hi");
    await waitForReply(
      page,
      ["What can I help", "on your mind", "what can I do", "How can I help"],
      15000,
    ).catch(() => undefined);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${outDir}/2-short-chat-1280.png` });

    // 3) long answer with numbered list + source chip
    await send(page, "how to book");
    await waitForReply(page, "Source:", 30000);
    await send(page, "explain step by step");
    // innerText omits list markers — wait for the real <ol> instead
    await page.waitForSelector(".msg-assistant ol li", { timeout: 30000 });
    await page.waitForTimeout(600); // let streaming settle
    await page.screenshot({ path: `${outDir}/3-long-answer-1280.png` });
    await ctx.close();
  }

  // 4) error state (API aborted on purpose)
  {
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await ctx.newPage();
    await page.route("**/api/chat", (route) => route.abort("failed"));
    await fresh(page);
    await send(page, "hello");
    await page.waitForSelector(".msg-failed", { timeout: 15000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${outDir}/4-error-1280.png` });
    await ctx.close();
  }

  // 5) dark mode (only meaningful for "after" — no theme toggle exists before)
  if (process.argv[2] === "after") {
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: "dark",
    });
    const page = await ctx.newPage();
    await fresh(page);
    await send(page, "how to book");
    await waitForReply(page, "Source:", 30000);
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${outDir}/5-dark-1280.png` });
    await ctx.close();
  }

  // 6) mobile 360
  {
    const ctx = await browser.newContext({
      viewport: { width: 360, height: 740 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    });
    const page = await ctx.newPage();
    await fresh(page);
    await send(page, "how to book");
    await waitForReply(page, "Source:", 30000);
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${outDir}/6-mobile-360.png` });
    await ctx.close();
  }

  await browser.close();
  console.log(`shots written to ${outDir}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
