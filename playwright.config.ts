import { defineConfig } from "playwright/test";

/**
 * CSRF-1: browser tests run against the production build, through the TLS proxy
 * that keeps the real Host and Origin (see tests/browser/stack.ts).
 *
 *   npm run build && npm run test:browser
 */
export default defineConfig({
  testDir: "tests/browser",
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["github"]] : [["list"]],
  use: {
    baseURL: `https://localhost:${process.env.BROWSER_PROXY_PORT ?? 3555}`,
    ignoreHTTPSErrors: true,
    trace: "retain-on-failure",
  },
});
