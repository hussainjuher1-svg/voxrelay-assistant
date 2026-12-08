/**
 * §16.9 — `machine.ts` is being split, and the split must be invisible.
 *
 * The zero-drift proof is the bank dump (8,929 rows compared field by field
 * before and after each extraction). That proof lives in CI as a diff of two
 * generated CSVs, which means it is only as good as the discipline of
 * generating them. These assertions are the cheap guard that runs every time:
 * the public surface the rest of the repo imports must not move, and the
 * extracted modules must stay extracted.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, existsSync } from "node:fs";

const MACHINE = readFileSync("src/server/assistant/dialog/machine.ts", "utf8");

describe("§16.9 — dialog/modularization", () => {
  it("keeps runDialog's public signature and the exports tests import", async () => {
    const mod = await import("@/server/assistant/dialog/machine");
    expect(typeof mod.runDialog).toBe("function");
    expect(typeof mod.freshState).toBe("function");
    expect(typeof mod.normalizeState).toBe("function");
    expect(typeof mod.loadFlowQuestionsForTest).toBe("function");
    expect(typeof mod.dialogRateLimiter).toBe("object");
    /* runDialog is an async function of (input, deps) -> Promise<Outcome>; a
     * generator would change how every caller drives it */
    expect(mod.runDialog.constructor.name).toBe("AsyncFunction");
    expect(mod.runDialog.length).toBe(2);
  });

  it("has extracted booking text and answer shaping out of the machine", () => {
    for (const f of [
      "src/server/assistant/dialog/flows/booking.ts",
      "src/server/assistant/dialog/flows/answerShaping.ts",
    ]) {
      expect(existsSync(f), f).toBe(true);
    }
    /* and they are no longer DEFINED in the machine — only imported from it.
     * Without this, a future edit re-adds a local copy and the two drift. */
    for (const fn of [
      "function askText(",
      "function summaryText(",
      "function fieldLines(",
      "function correctionTarget(",
      "function shortenForRepeat(",
      "function ellipsisQuery(",
      "function termEntry(",
    ]) {
      expect(MACHINE.includes("\n" + fn), fn).toBe(false);
    }
  });

  it("the extracted modules are pure — no state, no deps, no side effects", () => {
    const booking = readFileSync("src/server/assistant/dialog/flows/booking.ts", "utf8");
    const shaping = readFileSync("src/server/assistant/dialog/flows/answerShaping.ts", "utf8");
    for (const [name, src] of [["booking", booking], ["answerShaping", shaping]] as const) {
      /* they may READ config and the knowledge base; they must not own mutable
       * dialog state, which is what would make the extraction unsafe */
      expect(src, name).not.toMatch(/DialogState/);
      expect(src, name).not.toMatch(/let\s+state\b/);
    }
  });
});
