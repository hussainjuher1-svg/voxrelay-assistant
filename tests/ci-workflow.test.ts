/**
 * CI — the workflow's own scheduling rule.
 *
 * The job failed for three pushes on `tests/r1-ui-assets.test.ts: no production
 * build found`. Nothing was wrong with the test or the code: it spawns
 * `next start`, and CI ran it in the step that runs BEFORE the build. Every
 * other suite that spawns the server happens to be named `*-http.test.ts`, which
 * the step excludes — so the rule worked only as long as everyone remembered
 * that a naming convention was load-bearing.
 *
 * That is exactly the kind of rule that should be checked by a test instead of by
 * a comment. This file reads the workflow and asserts that every suite which
 * spawns the built server is either excluded from the build-free step or run in a
 * step after the build.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

const CI = readFileSync(".github/workflows/ci.yml", "utf8");

/** Suites that start the real built app (they need `.next/BUILD_ID`). */
function suitesSpawningTheServer(): string[] {
  return readdirSync("tests")
    .filter((f) => f.endsWith(".test.ts"))
    .filter((f) => {
      const src = readFileSync(`tests/${f}`, "utf8");
      return /next start|next\/dist\/bin\/next/.test(src);
    })
    .map((f) => `tests/${f}`);
}

/** The body of the build-free unit step. */
function buildFreeStepBody(): string {
  const start = CI.indexOf("2/7 Unit and acceptance tests");
  expect(start).toBeGreaterThan(-1);
  const rest = CI.slice(start);
  const runIdx = rest.indexOf("run: |");
  const nextStep = rest.indexOf("- name:", runIdx);
  return rest.slice(runIdx, nextStep === -1 ? undefined : nextStep);
}

function buildFreeExcludes(): string[] {
  return [...buildFreeStepBody().matchAll(/--exclude '([^']+)'/g)].map((m) => m[1]!);
}

function excluded(file: string, globs: string[]): boolean {
  return globs.some((g) => {
    /* the globs are of the form **\/tests/<pattern> */
    const pattern = g.replace(/\*\*\//, "").replace(/^tests\//, "");
    const name = file.replace(/^tests\//, "");
    if (pattern.startsWith("*")) {
      return name.endsWith(pattern.slice(1));
    }
    return name === pattern;
  });
}

describe("CI — the build-free unit step never runs a suite that needs a build", () => {
  it("finds the suites that spawn the built app", () => {
    const spawners = suitesSpawningTheServer();
    /* if this list empties, the detection broke and the test below is vacuous */
    expect(spawners.length).toBeGreaterThan(0);
    expect(spawners).toContain("tests/r1-ui-assets.test.ts");
  });

  it("every one of them is excluded from the build-free step, or schedules itself", () => {
    const globs = buildFreeExcludes();
    expect(globs.length, "the exclude list was not found in ci.yml").toBeGreaterThan(0);

    for (const f of suitesSpawningTheServer()) {
      if (excluded(f, globs)) continue;
      /* Not excluded by filename: then EITHER it skips itself when there is no
       * build, OR it is explicitly scheduled in a later step. It must be one of
       * those two, and a bare `spawn(next start)` with neither is the bug that
       * reddened three pushes. */
      const src = readFileSync(f, "utf8");
      const selfSkips =
        /existsSync\("\.next\/BUILD_ID"\)/.test(src) && /skipIf\(!hasBuild\)/.test(src);
      const scheduled = CI.includes(f);
      expect(
        selfSkips || scheduled,
        `${f} spawns the server, is not excluded from the build-free step, and is not scheduled after the build`,
      ).toBe(true);
    }
  });

  it("the build happens inside the step that runs the server suites, before them", () => {
    /* the build is the first line of 4/7, not a separate step — so the ordering
     * that matters is build-then-suites WITHIN that step */
    const step = CI.slice(CI.indexOf("4/7 HTTP end-to-end"));
    const buildAt = step.indexOf("npm run build");
    const httpAt = step.indexOf("npm run test:http");
    expect(buildAt).toBeGreaterThan(-1);
    expect(httpAt).toBeGreaterThan(-1);
    expect(buildAt).toBeLessThan(httpAt);
    /* and r1-ui-assets is scheduled after that build, in the same step */
    const uiAt = step.indexOf("tests/r1-ui-assets.test.ts");
    expect(uiAt).toBeGreaterThan(buildAt);
  });

  it("Playwright has a step, and it is after the build", () => {
    /* the browser suite is the one the brief asks to be reported */
    const pw = CI.indexOf("4b/7 Browser end-to-end");
    expect(pw).toBeGreaterThan(-1);
    expect(CI.indexOf("npm run build")).toBeLessThan(pw);
    expect(CI).toContain("npm run test:browser");
  });
});
