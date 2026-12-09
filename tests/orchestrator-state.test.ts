import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The orchestration contract that the R5 HTTP booking scenario caught.
 *
 * The bug: `runAssistant` ran the rules engine first (correct) and then, on the
 * deterministic path, read the dialog state back from `provider.getDebugInfo()`
 * — a DIFFERENT object that had never executed the engine, so it was null. The
 * date was asked for, never recorded, and the next turn started over with
 * "I didn't follow that one". Every in-process unit test passed; only the
 * six-turn booking flow over HTTP failed, and only at turn two.
 *
 * The regression guard is an assertion about the WIRING, because the wiring is
 * what broke, and a source assertion is the only way to see it without a
 * database, a server and fourteen turns of HTTP.
 */

const SRC = readFileSync("src/server/assistant/orchestrator.ts", "utf8");
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("dialog state is persisted from the engine that produced the reply", () => {
  it("captures the state alongside the deterministic reply", () => {
    expect(CODE).toContain("let deterministicState");
    expect(CODE).toMatch(/deterministicState\s*=\s*rules\.getDebugInfo\(\)/);
  });

  it("prefers that captured state over the provider's own debug info", () => {
    const at = CODE.indexOf("const dialogState =");
    expect(at).toBeGreaterThan(-1);
    const decl = CODE.slice(at, at + 400);
    expect(decl).toContain("deterministicState");
    expect(decl).toContain("debugInfo");
    /* the captured one must be the left-hand of the conditional chain, or the
     * provider's null wins and the flow is lost again */
    expect(decl.indexOf("deterministicState")).toBeLessThan(decl.indexOf("debugInfo"));
  });

  it("still saves that state with the optimistic-lock version", () => {
    /* the fix must not bypass the P0 guard that stops a stale turn erasing a
     * newer turn's slots */
    expect(CODE).toContain("saveDialogState(");
    expect(CODE).toContain("conversation.stateVersion");
  });

  it("does not read the state from a provider that never ran", () => {
    /* the exact shape of the bug */
    expect(CODE).not.toMatch(
      /const dialogState =\s*debugInfo && typeof debugInfo === "object" \? debugInfo\["dialogState"\] : undefined;/,
    );
  });
});

describe("the deterministic path still streams", () => {
  it("emits token events rather than one lump", () => {
    /* fakeStream exists so a locked or settled answer types itself out; a
     * regression here is invisible in tests but obvious to a user */
    expect(CODE).toContain("function* fakeStream");
    expect(CODE).toMatch(/fakeStream\(deterministicReply\)/);
  });

  it("never consults a model for a locked zone", () => {
    expect(CODE).toMatch(/mayConsultModel\(zone\.zone\)/);
  });

  it("tells the provider the turn is settled, so it does not re-decide", () => {
    expect(CODE).toMatch(/deterministicSettled:\s*useDeterministic/);
  });
});
