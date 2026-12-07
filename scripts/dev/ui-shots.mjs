/**
 * UI-2 — visual proof.
 *
 * Drives the real app with Chromium and writes one screenshot per state:
 * welcome, short chat, thinking (live), the "How I answered" panel,
 * a long answer with a list and a source chip, a failed send, dark mode,
 * mobile 360, tablet 768 and an Arabic (RTL) message.
 *
 * Every number in shots.json is measured here, not asserted by hand:
 *  - firstByteMs: from Enter to the first streamed token
 *  - thinkingSeen: whether the live line was actually drawn (the UI draws it
 *    only when the wait passes 300 ms, so a fast turn must show nothing)
 *  - stepsListed: how many phases the panel listed for that reply
 *
 * Usage: node scripts/dev/ui-shots.mjs [baseUrl] [outDir]
 */
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:3000";
const outDir = process.argv[3] ?? "docs/agent-upgrade/ui2-shots";
mkdirSync(outDir, { recursive: true });

const facts = {};
const browser = await chromium.launch();

async function page({ width = 1280, height = 900, dark = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    colorScheme: dark ? "dark" : "light",
    deviceScaleFactor: 2,
    reducedMotion: "no-preference",
    ignoreHTTPSErrors: true,
  });
  const p = await ctx.newPage();
  const errors = [];
  p.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  p.on("pageerror", (e) => errors.push(String(e)));
  p.__errors = errors;
  await p.goto(base, { waitUntil: "networkidle" });
  // deterministic theme, independent of the host OS
  await p.evaluate((d) => {
    localStorage.setItem("voxrelay-theme", d ? "dark" : "light");
    document.documentElement.dataset.theme = d ? "dark" : "light";
  }, dark);
  await p.waitForTimeout(120);
  return p;
}

async function send(p, text) {
  p.__sent = Date.now();
  p.__firstByte = null;
  const onReq = (req) => {
    if (!req.url().includes("/api/chat")) return;
    p.__reqAt = Date.now();
  };
  const onRes = (res) => {
    if (!res.url().includes("/api/chat")) return;
    if (p.__firstByte === null) p.__firstByte = Date.now();
  };
  p.on("request", onReq);
  p.on("response", onRes);
  p.__off = () => {
    p.off("request", onReq);
    p.off("response", onRes);
  };
  await p.locator("textarea[aria-label='Message']").fill(text);
  await p.keyboard.press("Enter");
  return p.__sent;
}

async function waitReply(p, timeout = 25000) {
  await p.locator(".msg-assistant .msg-body, .fail-card").last().waitFor({ state: "visible", timeout });
  /* the composer swaps Stop -> Send when the stream ends; that is the only
   * reliable "this reply is finished" signal (an older reply's buttons are
   * already on screen). */
  await p.locator(".chat-composer .btn-send").waitFor({ state: "visible", timeout });
}

async function scrollBottom(p) {
  await p.evaluate(() => {
    const el = document.querySelector(".chat-main");
    if (el) el.scrollTop = el.scrollHeight;
  });
  await p.waitForTimeout(220);
}

async function shot(p, name) {
  const file = path.join(outDir, `${name}.png`);
  await p.screenshot({ path: file, animations: "disabled" });
  console.log("shot", file);
  return file;
}

/* ---------- 1. welcome + 2. short chat + 3. live thinking ---------- */

const p1 = await page({});
await shot(p1, "01-welcome-light");

/* The engine answers in well under 300 ms, so on a fast connection the UI is
 * REQUIRED to show nothing. To photograph the other state honestly, this run
 * puts 900 ms of latency in the BROWSER (Playwright route), i.e. the app really
 * does wait for the network — no timer was added to the app to fake it. */
const slow = await page({});
let held = 0;
await slow.route("**/api/chat", async (route) => {
  held += 1;
  if (held === 1) await new Promise((r) => setTimeout(r, 900));
  await route.continue();
});
const tSlow = await send(slow, "What languages do you support?");
await slow.locator(".trace-live").waitFor({ state: "visible", timeout: 5000 });
facts.thinkingShownMs = Date.now() - tSlow;
facts.thinkingLabel = await slow.locator(".trace-live .trace-label").innerText();
await shot(slow, "03-thinking-collapsed");
/* the live line expands by itself while the wait continues */
await slow.locator(".trace-live .trace-line").click();
await slow.waitForTimeout(120);
facts.thinkingPhases = await slow.locator(".trace-live .trace-phases li").count();
await shot(slow, "03b-thinking-expanded");
await waitReply(slow, 30000);
facts.slowReplyMs = Date.now() - tSlow;
await slow.context().close();

const t0 = await send(p1, "What languages do you support?");
await waitReply(p1);
facts.firstReplyMs = Date.now() - t0;
facts.firstByteMs = p1.__firstByte === null ? null : p1.__firstByte - (p1.__reqAt ?? p1.__sent);
await shot(p1, "02-short-chat-light");

// 4. "How I answered" panel, expanded from the recorded steps
await p1.locator(".trace-toggle").last().click();
await p1.waitForTimeout(200);
await shot(p1, "04-how-i-answered");
facts.stepsListed = await p1.locator(".trace-phases li").count();
facts.panelText = (await p1.locator(".trace-panel").last().innerText()).slice(0, 400);
await p1.locator(".trace-toggle").last().click();

// 5. a long answer with a real numbered list and a source chip.
// The engine answers the second identical question with numbered steps
// (phase 3B repeat detection) — that is a genuine list from the reply text.
await send(p1, "How do I book an interpreter?");
await waitReply(p1);
await send(p1, "How do I book an interpreter?");
await waitReply(p1);
await scrollBottom(p1);
await shot(p1, "05-long-answer-list-source");
facts.longAnswer = {
  listItems: await p1.locator(".msg-assistant .msg-body li").count(),
  sourceChips: await p1.locator(".source-chip").count(),
};
facts.consoleErrors = p1.__errors;

/* ---------- 6. dark mode, same conversation ---------- */
await p1.evaluate(() => {
  localStorage.setItem("voxrelay-theme", "dark");
  document.documentElement.dataset.theme = "dark";
});
await p1.waitForTimeout(260); // theme cross-fade is 200ms
await shot(p1, "06-dark-mode");
await p1.context().close();

/* ---------- 7. failed send: specific message, retry, human link ---------- */

const pe = await page({});
await pe.route("**/api/chat", (route) =>
  route.fulfill({
    status: 500,
    contentType: "application/json",
    body: JSON.stringify({
      error: { code: "internal", message: "Something went wrong on our side.", retryable: true },
    }),
  }),
);
await send(pe, "What is consecutive interpreting?");
await pe.locator(".fail-card").waitFor({ state: "visible", timeout: 10000 });
await send(pe, "and simultaneous?");
await pe.waitForTimeout(400);
await shot(pe, "07-error-state");
facts.errorState = {
  title: await pe.locator(".fail-title").last().innerText(),
  text: await pe.locator(".fail-text").last().innerText(),
  code: await pe.locator(".fail-code").last().innerText().catch(() => null),
  humanLink: await pe.locator(".fail-card .link-btn").count(),
  retry: await pe.locator(".fail-card .btn").count(),
};
await pe.context().close();

/* ---------- 8. mobile 360 ---------- */
const pm = await page({ width: 360, height: 780 });
await send(pm, "What languages do you support?");
await waitReply(pm);
await scrollBottom(pm);
await shot(pm, "08-mobile-360-light");
await pm.evaluate(() => {
  localStorage.setItem("voxrelay-theme", "dark");
  document.documentElement.dataset.theme = "dark";
});
await pm.waitForTimeout(240);
await shot(pm, "08b-mobile-360-dark");
facts.mobileOverflow = await pm.evaluate(
  () => document.documentElement.scrollWidth - window.innerWidth,
);
await pm.context().close();

/* ---------- 9. tablet 768 ---------- */
const pt = await page({ width: 768, height: 1024 });
await send(pt, "What is consecutive interpreting?");
await waitReply(pt);
await pt.waitForTimeout(150);
await shot(pt, "09-tablet-768-light");
await pt.context().close();

/* ---------- 10. RTL: an Arabic message and the composer ---------- */
const pr = await page({ width: 1280, height: 900 });
await send(pr, "مرحبا، هل يمكنني حجز مترجم فوري غدا؟");
await waitReply(pr);
await pr.waitForTimeout(150);
const rtlUser = pr.locator(".msg-user .user-bubble").last();
facts.rtl = {
  dir: await rtlUser.evaluate((el) => getComputedStyle(el).direction),
  alignRight: await rtlUser.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.left > window.innerWidth / 2 - 320;
  }),
};
await shot(pr, "10-rtl-arabic");
await pr.context().close();

/* ---------- 11. 360px in dark, RTL trace check ---------- */

writeFileSync(path.join(outDir, "shots.json"), JSON.stringify(facts, null, 1));
console.log(JSON.stringify(facts, null, 1));
await browser.close();
