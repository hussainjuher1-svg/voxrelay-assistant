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

describe("the engine that produced the reply is the one that is read back", () => {
  it("captures the engine's debug record with the reply", () => {
    expect(CODE).toContain("let deterministicDebug");
    expect(CODE).toMatch(/deterministicDebug\s*=\s*rules\.getDebugInfo\(\)\s*\?\?\s*null/);
    expect(CODE).toMatch(/deterministicState\s*=\s*deterministicDebug\?\.dialogState/);
  });

  it("prefers that record over the provider's own debug info", () => {
    /* The bug was reading from `provider`, which on the deterministic path never
     * ran. The invariant is that the left-hand of the choice is the captured
     * record, so a null from the idle provider cannot win. */
    const at = CODE.indexOf("const debugInfo =");
    expect(at).toBeGreaterThan(-1);
    const decl = CODE.slice(at, at + 300);
    expect(decl).toContain("useDeterministic && deterministicDebug");
    expect(decl.indexOf("deterministicDebug")).toBeLessThan(decl.indexOf("provider.getDebugInfo"));
  });

  it("takes the dialog state out of that same record", () => {
    expect(CODE).toMatch(/const dialogState =\s*debugInfo && typeof debugInfo === "object" \? debugInfo\["dialogState"\] : undefined;/);
  });

  it("takes the step log from the same engine", () => {
    /* the R9 buttons and the "How I answered" panel both live in that record */
    expect(CODE).toContain("stepsFromProvider(useDeterministic ? rules : provider)");
  });

  it("still saves that state with the optimistic-lock version", () => {
    expect(CODE).toContain("saveDialogState(");
    expect(CODE).toContain("conversation.stateVersion");
  });

  it("never reads the state from a provider that did not run", () => {
    expect(CODE).not.toMatch(/useDeterministic && deterministicState && typeof deterministicState/);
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
    /* The gate used to be "is the zone lockable?" — `mayConsultModel(zone.zone)`
     * — and that question was wrong in both directions: it withheld a greeting
     * from the model, and it treated an open booking as a database lock, so a
     * question asked mid-booking could not reach the model either. The question
     * is now "has the deterministic engine already said the last word?", asked
     * of the engine's own report (providers/rag/gating.ts). Zone 1 locks are
     * still honoured there, under `zone-1:*`. */
    expect(CODE).toMatch(/shouldSettleModel\(\{\s*zone,\s*turn:\s*turnKind\s*\}\)/);
    expect(CODE).not.toMatch(/mayConsultModel\(zone\.zone\)/);
  });

  it("tells the provider the turn is settled, so it does not re-decide", () => {
    expect(CODE).toMatch(/deterministicSettled:\s*useDeterministic/);
  });
});
