/**
 * CSRF-1 — the browser paths that the HTTP tests could not see.
 *
 * Every test here failed (or could not exist) before the fix: the old token
 * lived only in a cookie, and a browser that could not store or read that cookie
 * sent messages with no token forever. `npm run test:e2e` passed throughout,
 * because it carries cookies itself and never asks a browser to do it.
 */
import { expect, test, type Page } from "playwright/test";
import {
  ALL_ORIGINS,
  APP_PORT,
  ORIGIN,
  startApp,
  startProxy,
  startStripProxy,
  stopApp,
  stopStack,
} from "./stack";

const UI_PORT = 3556;
const SECRET = "csrf-1-test-secret-0123456789abcdef";
const ROTATED = "rotated-secret-fedcba9876543210fedcba98";

const composer = "textarea";

async function send(page: Page, text: string) {
  await page.locator(composer).first().waitFor({ state: "visible" });
  await page.locator(composer).first().fill(text);
  await page.locator(composer).first().press("Enter");
  // the reply is streamed; wait for the user's own bubble to leave the
  // "pending" state by watching for the answer text or a failure card
  await expect(
    page.locator(".fail-card, .msg-assistant, [data-role='assistant'], .answer").first(),
  ).toBeVisible({ timeout: 20_000 });
}

async function expectAnswered(page: Page, asked: string) {
  await expect(page.locator("body")).toContainText(asked);
  await expect(page.locator(".fail-card")).toHaveCount(0);
}

test.beforeAll(async () => {
  await startApp(SECRET);
  await startProxy();
});

test.afterAll(async () => {
  await stopStack();
});

test("first send of a new visit works", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  const meta = await page.locator('meta[name="csrf-token"]').getAttribute("content");
  expect(meta, "the document must carry a token").toBeTruthy();
  await send(page, "hi");
  await expectAnswered(page, "hi");
});

test("reload, then send works (the token survives a fresh document)", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "hi");
  const tokenBefore = await page.locator('meta[name="csrf-token"]').getAttribute("content");
  await page.reload();
  const tokenAfter = await page.locator('meta[name="csrf-token"]').getAttribute("content");
  expect(tokenAfter, "a token we signed is reused across reloads").toBe(tokenBefore);
  await send(page, "bro");
  await expectAnswered(page, "bro");
});

test("a stale cookie from an older build is replaced, not fatal", async ({ page, context }) => {
  await context.addCookies([
    {
      name: "voxrelay_csrf",
      value: "stale_from_an_older_build",
      domain: "localhost",
      path: "/",
      secure: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto(`${ORIGIN}/`);
  const meta = await page.locator('meta[name="csrf-token"]').getAttribute("content");
  expect(meta).toBeTruthy();
  expect(meta).not.toBe("stale_from_an_older_build");
  await send(page, "hi");
  await expectAnswered(page, "hi");
  const cookies = await context.cookies();
  const csrf = cookies.find((c) => c.name === "voxrelay_csrf");
  expect(csrf?.value, "the stale cookie was replaced with a signed one").not.toBe(
    "stale_from_an_older_build",
  );
});

test("two tabs can both send", async ({ page, context }) => {
  await page.goto(`${ORIGIN}/`);
  const second = await context.newPage();
  await second.goto(`${ORIGIN}/`);
  await send(page, "hi");
  await expectAnswered(page, "hi");
  await send(second, "bro");
  await expectAnswered(second, "bro");
});

test("a server restart with the same secret keeps old cookies working", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "hi");
  await expectAnswered(page, "hi");
  await startApp(SECRET);
  await startProxy();
  await page.reload();
  await send(page, "how do I book an interpreter?");
  await expectAnswered(page, "book");
});

test("a rotated secret is recovered silently, not with a dead end", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  await send(page, "hi");
  await expectAnswered(page, "hi");
  // the browser now holds a token signed with the old secret
  await startApp(ROTATED);
  await startProxy();
  await send(page, "bro");
  // no visible error: the 403 was answered with a fresh token and retried once
  await expectAnswered(page, "bro");
  await expect(page.locator(".fail-card")).toHaveCount(0);
});

test("when recovery fails twice, the user is offered a new chat", async ({ page }) => {
  await page.goto(`${ORIGIN}/`);
  // force the unrecoverable shape: every attempt is rejected, with a token that
  // is itself rejected — the worst case the client must never loop on
  await page.route("**/api/chat", async (route) => {
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      headers: { "x-csrf-token": "not-a-signed-token" },
      body: JSON.stringify({
        error: { code: "csrf_token_invalid", message: "Security token expired", retryable: true },
      }),
    });
  });
  await page.locator(composer).first().fill("hi");
  await page.locator(composer).first().press("Enter");
  await expect(page.locator(".fail-card")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".fail-card")).toContainText("fresh start");
  await expect(page.getByRole("button", { name: "Start a new chat" })).toBeVisible();
});

test("works when nothing stores the CSRF cookie at all (the CSRF-1 environment)", async ({
  page,
  context,
}) => {
  // The exact shape the user hit: the document loads, every `Set-Cookie:
  // voxrelay_csrf` is dropped on the way to the browser, so `document.cookie`
  // is empty and the old client had nothing to echo. The token in the document
  // is the whole fix.
  const stripProxy = await startStripProxy(UI_PORT);
  try {
    await page.goto(`https://localhost:${UI_PORT}/`);
    expect(await page.evaluate(() => document.cookie)).not.toContain("voxrelay_csrf");
    // the user-visible assertion first: a message goes through with no cookie
    await send(page, "hi");
    await expectAnswered(page, "hi");
    await send(page, "bro");
    await expectAnswered(page, "bro");
    // …because the document carried the token all along
    const meta = await page.locator('meta[name="csrf-token"]').getAttribute("content");
    expect(meta, "the document carries the token when no cookie can").toBeTruthy();
    expect(await context.cookies(), "no csrf cookie was ever stored").not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "voxrelay_csrf" })]),
    );
  } finally {
    try {
      process.kill(-(stripProxy.pid ?? 0), "SIGTERM");
    } catch {
      stripProxy.kill("SIGTERM");
    }
  }
});

test("a rejected send is retried once with the token from the rejection", async ({ page }) => {
  // a token the SERVER would accept — the point is that the retry uses the
  // token from the rejection, so the rejection must carry a real one
  const boot = await page.request.get(`${ORIGIN}/`);
  const freshToken = boot.headers()["x-csrf-token"] ?? "";
  expect(freshToken, "the server hands a token on a plain page load").toBeTruthy();

  await page.goto(`${ORIGIN}/`);
  let chatCalls = 0;
  await page.route("**/api/chat", async (route) => {
    chatCalls += 1;
    if (chatCalls > 1) {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      headers: { "x-csrf-token": freshToken },
      body: JSON.stringify({
        error: { code: "csrf_token_invalid", message: "Security token expired", retryable: true },
      }),
    });
  });
  await send(page, "hi");
  await expect(page.locator(".fail-card")).toHaveCount(0);
  await expect(page.locator("body")).toContainText("hi");
  expect(chatCalls, "one silent retry, not a loop").toBe(2);
});

test("protection is intact: cross-site and token-less POSTs are still rejected", async ({
  request,
}) => {
  const foreignOrigin = await request.post(`${ORIGIN}/api/chat`, {
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    data: { message: "hi" },
  });
  expect(foreignOrigin.status()).toBe(403);
  expect((await foreignOrigin.json()).error.code).toBe("cross_origin");

  const noToken = await request.post(`${ORIGIN}/api/chat`, {
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    data: { message: "hi" },
  });
  expect(noToken.status()).toBe(403);
  const body = await noToken.json();
  expect(body.error.code).toBe("csrf_token_invalid");
  // …and it hands back something to retry with, which is the whole point
  expect(body.error.csrfToken).toMatch(/^[0-9a-f]{32}\.[A-Za-z0-9_-]+$/);
});

test("the app is reachable at all through the proxy (sanity for every test above)", async ({
  request,
}) => {
  const health = await request.get(`http://127.0.0.1:${APP_PORT}/api/health`);
  expect(health.status()).toBe(200);
});
