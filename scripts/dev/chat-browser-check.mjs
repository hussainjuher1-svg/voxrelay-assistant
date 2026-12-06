import { chromium } from "playwright";

const url = process.argv[2] ?? "http://127.0.0.1:3000";
const browser = await chromium.launch();
const page = await browser.newPage();
const log = [];
page.on("request", (r) => {
  if (r.url().includes("/api/chat")) {
    log.push({ phase: "request", method: r.method(), url: r.url(), headers: r.headers() });
  }
});
page.on("response", async (r) => {
  if (r.url().includes("/api/chat")) {
    log.push({ phase: "response", status: r.status() });
    try { log.push({ phase: "body", body: (await r.text()).slice(0, 300) }); } catch {}
  }
});
page.on("console", (m) => { if (m.type() === "error") log.push({ phase: "console", text: m.text() }); });

await page.goto(url, { waitUntil: "networkidle" });
const cookies = await page.context().cookies();
log.push({ phase: "cookies", cookies });

const input = page.locator(".chat-composer textarea, .chat-composer input[type=text], textarea").first();
await input.fill("hi");
await page.keyboard.press("Enter");
await page.waitForTimeout(4000);

const bodyText = await page.locator("body").innerText();
log.push({ phase: "ui", text: bodyText.slice(0, 800) });
await page.screenshot({ path: "/tmp/repro.png", fullPage: false });
console.log(JSON.stringify(log, null, 1));
await browser.close();
