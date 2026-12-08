/**
 * R1-UI — the page's own stylesheets and fonts must load.
 *
 * This exists because the page shipped once in a state that looked unstyled:
 * raw Times New Roman, `.sr-only` labels in the flow, the nav stacked. The cause
 * was a stale server process serving HTML that referenced CSS hashes the build
 * had already replaced — every `<link rel="stylesheet">` 404'd, and with no
 * stylesheet the layout is not "slightly off", it is absent.
 *
 * Nothing in the unit suites can catch that: they import components, and a
 * component does not know its asset URLs. So this test starts the real built app
 * and does what a browser does — fetch `/`, collect every same-origin
 * `<link rel="stylesheet">` and every `url()` in those files, and demand 200 for
 * each. A hash mismatch, a pruned `.next`, or a half-finished build fails here
 * instead of in a screenshot.
 *
 * It also checks the two specific things that were visible when it broke:
 *   - the utility class that hides screen-reader text is actually defined, so
 *     "Language" cannot appear as body copy;
 *   - the stylesheet contains the app's own selectors (`.seg-nav`,
 *     `.hero-greeting`, …) rather than being a 200 from a placeholder.
 *
 * Requires `npm run build` first, like every other suite that spawns the server.
 * In CI it runs in the step that builds the artifact (4/7). The first version of
 * this header said "like every other *-http suite" and it was not NAMED like one,
 * so the CI globs did not exclude it from the build-free step and the whole job
 * failed on a missing `.next/BUILD_ID` — a naming rule that only worked because
 * everyone remembered it. `spawnsBuild` below is the rule, checked by
 * tests/ci-workflow.test.ts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let PORT = 0;
let BASE = "";
let server: ChildProcess | null = null;
let serverLog = "";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/`);
      if (res.status > 0) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start within ${timeoutMs}ms\n${serverLog}`);
}

/** Explicit marker: this suite needs the built artifact, so CI must schedule it
 *  after `npm run build`. */
export const spawnsBuild = true;

const hasBuild = existsSync(".next/BUILD_ID");

beforeAll(async () => {
  /* SKIP, not throw, when there is no artifact. A missing build is a scheduling
   * problem, not a regression, and throwing turned it into a red job that said
   * nothing about the code. The assertions below are still skipped where they
   * cannot be measured — `it.skipIf` — so this never passes silently by accident
   * in the job that does build. */
  if (!hasBuild) return;
  PORT = Number(process.env.R1_UI_PORT ?? (await freePort()));
  BASE = `http://127.0.0.1:${PORT}`;
  server = spawn(
    "node",
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(PORT)],
    {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  server.stdout?.on("data", (d: Buffer) => (serverLog += d.toString()));
  server.stderr?.on("data", (d: Buffer) => (serverLog += d.toString()));
  await waitForServer();
}, 90_000);

afterAll(() => {
  if (server?.pid) {
    try {
      process.kill(-server.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
});

/** Every same-origin asset URL the document points at. */
function assetUrls(html: string): string[] {
  const urls = new Set<string>();
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = /rel="([^"]*)"/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    if (!/\bstylesheet\b/.test(rel)) continue;
    const href = /href="([^"]*)"/i.exec(tag)?.[1];
    if (href && href.startsWith("/")) urls.add(href);
  }
  return [...urls];
}

describe.skipIf(!hasBuild)("the built page loads its own CSS and fonts", () => {
  it("serves the home page and names at least one stylesheet", async () => {
    const res = await fetch(`${BASE}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const css = assetUrls(html);
    expect(css.length, "no <link rel=stylesheet> in the served HTML").toBeGreaterThan(0);
  });

  it("every stylesheet the HTML references returns 200", async () => {
    const html = await (await fetch(`${BASE}/`)).text();
    const css = assetUrls(html);
    const failed: Array<{ url: string; status: number }> = [];
    for (const url of css) {
      const res = await fetch(`${BASE}${url}`);
      if (res.status !== 200) failed.push({ url, status: res.status });
    }
    expect(failed, "stale CSS hash — the server is serving a build that no longer exists").toEqual(
      [],
    );
  });

  it("the stylesheets contain the app's own rules, and every font they name loads", async () => {
    const html = await (await fetch(`${BASE}/`)).text();
    const css = assetUrls(html);
    let all = "";
    for (const url of css) all += await (await fetch(`${BASE}${url}`)).text();

    /* the page is styled by our stylesheet, not merely by a 200 response */
    for (const selector of [".seg-nav", ".hero-greeting", ".suggestion-tile", ".visually-hidden"]) {
      expect(all, `stylesheet is missing ${selector}`).toContain(selector);
    }

    /* `.visually-hidden` must actually hide: without this rule the label
       "Language" renders as body copy, which is what "unstyled" looked like */
    const rule = /\.visually-hidden\{([^}]*)\}/.exec(all)?.[1] ?? "";
    expect(rule).toMatch(/position:\s*absolute/);
    expect(rule).toMatch(/clip:/);

    /* the self-hosted fonts are part of the stylesheet's contract: a missing
       woff2 falls back to Times New Roman, which is the symptom, again */
    const fonts = [...new Set([...all.matchAll(/url\(([^)]*\.woff2?)\)/g)].map((m) => m[1]!))];
    expect(fonts.length, "no font files referenced").toBeGreaterThan(0);
    const broken: Array<{ url: string; status: number }> = [];
    for (const font of fonts) {
      const path = font.replace(/^["']|["']$/g, "");
      const res = await fetch(`${BASE}${path.startsWith("/") ? path : `/${path}`}`);
      if (res.status !== 200) broken.push({ url: path, status: res.status });
    }
    expect(broken, "a font file the CSS names is missing — text will fall back").toEqual([]);
  });

  it("every page in the app loads its CSS too", async () => {
    for (const page of ["/", "/sight-translation", "/live-notes", "/delete-my-data"]) {
      const res = await fetch(`${BASE}${page}`);
      expect(res.status, page).toBe(200);
      const css = assetUrls(await res.text());
      expect(css.length, `${page} names no stylesheet`).toBeGreaterThan(0);
      for (const url of css) {
        const asset = await fetch(`${BASE}${url}`);
        expect(asset.status, `${page} -> ${url}`).toBe(200);
      }
    }
  });
});
