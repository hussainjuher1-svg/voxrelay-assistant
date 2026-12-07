/**
 * R4 — proof that the language layer works in a real browser.
 *
 *   node scripts/dev/i18n-shots.mjs [baseUrl] [outDir]
 *
 * What it checks, and records in i18n-shots.json (no hand-written claims):
 *  1. the picker lists only complete locales (it reads the <option> list)
 *  2. switching to বাংলা changes the header, the welcome copy and dir
 *  3. switching to العربية flips the document to RTL — and an ENGLISH message
 *     inside that RTL page is still laid out left-to-right, i.e. the
 *     "?How do I book…" mirroring bug is gone (checked with
 *     getComputedStyle(direction) and by the offset of the "?" in the box)
 *  4. اردو gets the same treatment
 *
 * Requires a production build served with the full locale list (the default).
 */
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:3000";
const outDir = process.argv[3] ?? "docs/agent-upgrade/r4-shots";
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const facts = { base, locales: [], shots: [], errors: [] };

async function open({ width = 1280, height = 900 } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    colorScheme: "light",
    deviceScaleFactor: 2,
    ignoreHTTPSErrors: true,
  });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") facts.errors.push(m.text());
  });
  page.on("pageerror", (e) => facts.errors.push(String(e)));
  await page.goto(base, { waitUntil: "networkidle" });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
  return page;
}

const shot = async (page, name) => {
  const file = path.join(outDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  facts.shots.push(file);
  return file;
};

/** The language `<select>` only renders when more than one locale is complete. */
async function pickerOptions(page) {
  const select = page.locator("#lang-select");
  if ((await select.count()) === 0) return { present: false, options: [] };
  const options = await select.locator("option").evaluateAll((els) =>
    els.map((e) => ({ value: e.value, label: e.textContent })),
  );
  return { present: true, options };
}

const page = await open();

/* ---------- 1. the picker ---------- */
const picker = await pickerOptions(page);
facts.picker = picker;
await shot(page, "1-en-welcome");

/* ---------- 2. Bengali ---------- */
await page.selectOption("#lang-select", "bn");
await page.waitForTimeout(300);
facts.bengali = {
  title: await page.locator(".chat-title").innerText(),
  subtitle: await page.locator(".chat-sub").innerText(),
  welcome: await page.locator(".welcome-title").innerText(),
  firstCard: await page.locator(".suggestion-card span").nth(1).innerText(),
  placeholder: await page.locator("textarea").getAttribute("placeholder"),
  dir: await page.evaluate(() => getComputedStyle(document.querySelector(".chat-shell")).direction),
  htmlDir: await page.evaluate(() => document.documentElement.dir),
  htmlLang: await page.evaluate(() => document.documentElement.lang),
};
await shot(page, "2-bn-welcome");

/* a Bengali reply, so the screenshot shows the bot answering in Bangla */
await page.locator("textarea").fill("amar ekta dovashi dorkar agami kal");
await page.locator("textarea").press("Enter");
await page.waitForTimeout(2500);
facts.bengali.reply = await page.evaluate(() => {
  /* the assistant's own words, not the English trace chrome above them */
  const bodies = [...document.querySelectorAll(".msg-assistant .msg-body")];
  for (const body of bodies.reverse()) {
    for (const line of (body.innerText ?? "").split("\n")) {
      if (/[\u0980-\u09FF]/.test(line)) return line.trim();
    }
  }
  return null;
});
await shot(page, "3-bn-reply");

/* ---------- 3. Arabic (RTL) ----------
 * a NEW browser context, not a reload: the conversation is restored from
 * storage, so only an empty context shows the welcome copy again. */
const arPage = await open();
await arPage.selectOption("#lang-select", "ar");
const page2 = arPage;
await page2.waitForTimeout(300);
facts.arabic = {
  title: await page2.locator(".chat-title").innerText(),
  welcome: await page2.locator(".welcome-title").innerText(),
  placeholder: await page2.locator("textarea").getAttribute("placeholder"),
  dir: await page2.evaluate(() => getComputedStyle(document.querySelector(".chat-shell")).direction),
  htmlDir: await page2.evaluate(() => document.documentElement.dir),
  htmlLang: await page2.evaluate(() => document.documentElement.lang),
};
await shot(page2, "4-ar-welcome");

/* an English message must not be mirrored inside the RTL page */
await page2.locator("textarea").fill("How do I book an interpreter?");
await page2.locator("textarea").press("Enter");
await page2.waitForTimeout(2500);
facts.arabic.englishMessage = await page2.evaluate(() => {
  const bubbles = [...document.querySelectorAll(".user-bubble")];
  const last = bubbles[bubbles.length - 1];
  if (!last) return null;
  const style = getComputedStyle(last);
  const text = last.textContent ?? "";
  const range = document.createRange();
  range.selectNodeContents(last);
  const rects = [...range.getClientRects()];
  const firstRect = rects[0];
  return {
    text,
    direction: style.direction,
    unicodeBidi: style.unicodeBidi,
    dirAttribute: last.getAttribute("dir"),
    /* the "?" must sit to the RIGHT of "How" for an LTR run */
    questionAtRight: firstRect ? last.getBoundingClientRect().right - firstRect.right < 40 : null,
    startsWithHow: text.trim().startsWith("How"),
  };
});
await shot(page2, "5-ar-english-message");

/* ---------- 4. Urdu ---------- */
const urPage = await open();
await urPage.selectOption("#lang-select", "ur");
await urPage.waitForTimeout(300);
facts.urdu = {
  title: await urPage.locator(".chat-title").innerText(),
  welcome: await urPage.locator(".welcome-title").innerText(),
  dir: await urPage.evaluate(() => getComputedStyle(document.querySelector(".chat-shell")).direction),
  htmlDir: await urPage.evaluate(() => document.documentElement.dir),
  htmlLang: await urPage.evaluate(() => document.documentElement.lang),
};
await shot(urPage, "6-ur-welcome");

/* ---------- 5. back to English, still LTR ---------- */
await urPage.selectOption("#lang-select", "en");
await urPage.waitForTimeout(300);
facts.english = {
  title: await urPage.locator(".chat-title").innerText(),
  dir: await urPage.evaluate(() => getComputedStyle(document.querySelector(".chat-shell")).direction),
  htmlDir: await urPage.evaluate(() => document.documentElement.dir),
};

await browser.close();
writeFileSync(path.join(outDir, "i18n-shots.json"), `${JSON.stringify(facts, null, 2)}\n`);
console.log(JSON.stringify(facts, null, 2));
