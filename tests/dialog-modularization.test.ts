/**
 * §16.9 / §2 — `machine.ts` is being split, and the split must be invisible.
 *
 * The zero-drift proof is the bank dump (8,929 rows compared field by field
 * before and after each extraction), plus goldens and the eval suite. That proof
 * is only as good as the discipline of regenerating it. These assertions are the
 * cheap guard that runs on every commit: the public surface the rest of the repo
 * imports must not move, the extracted modules must stay extracted, and the
 * modules must stay pure enough that moving code between them cannot change a
 * reply.
 *
 * The boundary is a real one, not a line count. `runDialog` is a single ~3,900
 * line generator whose locals are interleaved; carving the FLOW logic out of it
 * would be a rewrite, and a rewrite is how a "behaviour-preserving" refactor
 * stops being one. What moved is the part that is a function of its arguments:
 * lexicons, sentences, and predicates.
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

  it("has every extracted module on disk", () => {
    for (const f of [
      "src/server/assistant/dialog/flows/booking.ts",
      "src/server/assistant/dialog/flows/answerShaping.ts",
      "src/server/assistant/dialog/flows/cancelLookup.ts",
      "src/server/assistant/dialog/routing/textRules.ts",
      "src/server/assistant/dialog/handoff/text.ts",
    ]) {
      expect(existsSync(f), f).toBe(true);
    }
  });

  it("has extracted booking text and answer shaping OUT of the machine", () => {
    /* they are imported now, never DEFINED. Without this a future edit re-adds
     * a local copy and the two drift. */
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

  it("has extracted the pre-router lexicons and the handoff/lookup sentences", () => {
    for (const gone of [
      "const PROMPT_PROBE =",
      "const AFFIRM =",
      "const NEG =",
      "const FILLER =",
      "const CONTACT_REFUSAL =",
      "const REFUSE_BOTH =",
      "const ALT_ASK",
      "const FIELD_BUTTONS",
      "const LANGUAGE_STATUS_STOP",
      "const HELP_REQUEST =",
      "const HELP_HAS_TASK =",
      "const REPEAT_LEADS",
      "const APOLOGY_STICKY",
      "const GIBBERISH_NUDGE",
      "function nonLatinShare(",
    ]) {
      expect(MACHINE.includes(gone), gone).toBe(false);
    }
    /* the notices and the lookup sentence are functions of their arguments */
    expect(MACHINE).not.toContain("A human will pick up this conversation (ticket");
    expect(MACHINE).not.toContain("A person has your chat (ticket");
    expect(MACHINE).not.toContain("Found booking ${b.id}");
  });

  it("every extracted module is pure — no dialog state, no store, no clock", () => {
    const files = [
      "flows/booking.ts",
      "flows/answerShaping.ts",
      "flows/cancelLookup.ts",
      "routing/textRules.ts",
      "handoff/text.ts",
    ];
    for (const f of files) {
      const src = readFileSync(`src/server/assistant/dialog/${f}`, "utf8");
      /* they may read config and the knowledge base; they must not own mutable
       * dialog state or reach for time — that is what would make an extraction
       * change behaviour */
      expect(src, f).not.toMatch(/let\s+state\b/);
      expect(src, f).not.toMatch(/state\.[a-zA-Z]+\s*=/);
      expect(src, f).not.toMatch(/new Date\(\)/);
      expect(src, f).not.toMatch(/from "\.\.\/state"/);
    }
    /* routing/textRules has NO imports at all: that is what keeps it out of an
     * import cycle with safety.ts, which imports the emergency lexicon */
    const rules = readFileSync("src/server/assistant/dialog/routing/textRules.ts", "utf8");
    expect(rules).not.toMatch(/^import /m);
  });

  it("machine.ts is meaningfully smaller than it started", () => {
    /* 4,690 at the start of Phase 2. The number is not the goal — the goal is
     * that the pure seams are out — but a regression here means something was
     * pasted back in. */
    const lines = MACHINE.split("\n").length;
    expect(lines).toBeLessThan(4400);
  });
});
