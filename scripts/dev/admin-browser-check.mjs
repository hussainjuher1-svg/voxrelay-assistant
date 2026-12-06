import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const log = [];
page.on("response", (r) => {
  if (r.url().includes("/api/admin")) log.push(`${r.status()} ${new URL(r.url()).pathname}`);
});
await page.goto("http://127.0.0.1:3000/admin", { waitUntil: "networkidle" });
log.push("login form visible: " + (await page.locator("input[type=password]").count()));
await page.fill("input[type=email]", "ops@voxrelay.local");
await page.fill("input[type=password]", "correct horse battery staple");
await page.click("button[type=submit]");
await page.waitForTimeout(1500);
log.push("after login, heading: " + (await page.locator("h1").first().innerText()));
await page.screenshot({ path: "/tmp/admin-tickets.png" });
// switch to bookings tab
await page.getByRole("tab", { name: "Bookings" }).click();
await page.waitForTimeout(800);
await page.screenshot({ path: "/tmp/admin-bookings.png" });
log.push("bookings rows: " + (await page.locator("table tbody tr").count()));
// audit tab
await page.getByRole("tab", { name: "Audit log" }).click();
await page.waitForTimeout(800);
log.push("audit rows: " + (await page.locator("table tbody tr").count()));
await page.screenshot({ path: "/tmp/admin-audit.png" });
console.log(log.join("\n"));
await browser.close();
