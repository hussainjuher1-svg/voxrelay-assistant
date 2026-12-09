/**
 * THE RULES-FIRST GATE — who answers a turn when a model is configured.
 *
 * The complaint this file answers was precise: with `LLM_PROVIDER=openai-compatible`
 * the deterministic engine "hijacked" Zone 2 and Zone 3. It did, and for one
 * reason — the orchestrator decided whether a model could answer by asking
 * whether the ZONE was lockable:
 *
 *     useDeterministic = !providerIsModel || !mayConsultModel(zone.zone)
 *
 * Zone 1 is "not consultable", so everything classified Zone 1 was answered by
 * the rules engine. That is right for an emergency and for a price. It was also
 * applied to smalltalk (a greeting is Zone 3, so a greeting did reach a model —
 * unless the rules had already classified it `deterministicSettled`, which the
 * fallback-handoff path did) and, worse, to ANY turn with an open booking: the
 * zone classifier locks `booking-operation` whenever a flow is open, so "Explain
 * how medical interpreting works" was classified as a database write, locked,
 * never reached the model, and was answered by misreading "Medical" as a
 * language.
 *
 * These tests pin the two halves of the fix:
 *   1. the gate itself (pure): the four things that settle, and the many that do
 *      not, and that a mid-flow interruption never settles;
 *   2. the wiring: the orchestrator asks the gate, the engine reports the fact,
 *      and a Zone 3 casual turn actually reaches the chain.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { classifyZone } from "@/server/assistant/providers/rag/zones";
import {
  shouldSettleModel,
  UNSETTLED_TURN,
} from "@/server/assistant/providers/rag/gating";
import { deriveTurnKind } from "@/server/assistant/dialog/flows/turnKind";
import { configuredModel } from "@/server/assistant/providers/llm/modelName";

const fact = (
  o: Partial<Parameters<typeof deriveTurnKind>[0]> = {},
): ReturnType<typeof deriveTurnKind> =>
  deriveTurnKind({
    wroteBooking: false,
    safetyAnswered: false,
    linkedAnswer: false,
    slotInterrupted: false,
    inFlow: false,
    ...o,
  });

describe("the gate settles only what the engine has already decided", () => {
  it("settles every Zone 1 lock, including the ones a model used to write", () => {
    for (const text of [
      "I have chest pain right now",
      "talk to a human",
      "how much does an interpreter cost",
      "what is the dosage of insulin for a child",
    ]) {
      const zone = classifyZone(text);
      expect(zone.zone, text).toBe(1);
      const v = shouldSettleModel({ zone, turn: UNSETTLED_TURN });
      expect(v.settled, text).toBe(true);
      expect(v.reason, text).toMatch(/^zone-1:/);
    }
  });

  it("settles a booking write, a slot answer and a safety refusal", () => {
    const zone3 = classifyZone("hello");
    expect(shouldSettleModel({ zone: zone3, turn: fact({ wroteBooking: true }) }).reason)
      .toBe("booking-write");
    expect(shouldSettleModel({ zone: zone3, turn: fact({ inFlow: true }) }).reason)
      .toBe("flow-step");
    expect(shouldSettleModel({ zone: zone3, turn: fact({ safetyAnswered: true }) }).reason)
      .toBe("safety");
  });

  it("settles a linked answer — the Source line is the answer", () => {
    const zone = classifyZone("what is interpretation");
    expect(zone.zone).toBe(2);
    const v = shouldSettleModel({ zone, turn: fact({ linkedAnswer: true }) });
    expect(v).toEqual({ settled: true, reason: "linked-answer" });
  });

  it("lets the model answer a greeting, mood, smalltalk and an open-ended ask", () => {
    for (const text of [
      "hi",
      "how are you?",
      "thanks so much",
      "tell me something interesting about the weather",
      "zzzz qqqq",
    ]) {
      const zone = classifyZone(text);
      expect(zone.zone, text).toBe(3);
      expect(shouldSettleModel({ zone, turn: UNSETTLED_TURN }).settled, text).toBe(false);
    }
  });

  it("lets the model answer an honest miss — that is what it can improve", () => {
    /* a miss is reported as settledBy "none", never as a linked answer */
    const zone = classifyZone("tell me something interesting about the weather");
    const turn = fact({ linkedAnswer: false });
    expect(turn.settledBy).toBe("none");
    expect(shouldSettleModel({ zone, turn }).reason).toBe("model");
  });

  it("NEVER settles a question asked mid-flow, even with the flow open", () => {
    /* the zone classifier reports the interrupted turn on its merits */
    const zone = classifyZone("Explain how medical interpreting works", {
      inFlow: true,
      slotAnswer: false,
    });
    expect(zone.locked).toBe(false);
    const turn = fact({ inFlow: true, slotInterrupted: true, linkedAnswer: true });
    expect(turn.settledBy).toBe("linked");
    /* a linked answer stands; an interrupted turn that MISSES must not */
    const miss = fact({ inFlow: true, slotInterrupted: true });
    expect(miss.settledBy).toBe("none");
    expect(shouldSettleModel({ zone, turn: miss })).toEqual({
      settled: false,
      reason: "model",
    });
  });

  it("keeps the booking-step settlement for the slot ANSWER in the same flow", () => {
    const zone = classifyZone("french", { inFlow: true });
    const turn = fact({ inFlow: true });
    expect(turn.settledBy).toBe("booking-step");
    expect(shouldSettleModel({ zone, turn }).settled).toBe(true);
  });

  it("derives the strongest reason once, in priority order", () => {
    /* an emergency that also filed a handover is still a safety turn */
    expect(fact({ safetyAnswered: true, wroteBooking: true }).settledBy).toBe("safety");
    expect(fact({ wroteBooking: true, linkedAnswer: true, inFlow: true }).settledBy)
      .toBe("write");
  });
});

describe("the engine reports the fact the gate reads", () => {
  const CODE = readFileSync("src/server/assistant/orchestrator.ts", "utf8");

  it("asks the gate, not the zone, whether a model may answer", () => {
    expect(CODE).toMatch(/shouldSettleModel\(\{\s*zone,\s*turn:\s*turnKind\s*\}\)/);
    expect(CODE).toContain("getLastTurnKind()");
  });

  it("reports an interruption to the zone classifier instead of locking the flow", () => {
    expect(CODE).toMatch(/slotAnswer:\s*false/);
  });

  it("never consults the gate when there is no model to reach", () => {
    /* providerIsModel short-circuits: auto/rules take the deterministic stream
     * before the gate can matter, which is what keeps every golden identical */
    expect(CODE).toMatch(/const useDeterministic = !providerIsModel \|\| verdict\.settled;/);
  });
});

describe("the model a provider reports is the model it calls", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("prefers LLM_MODEL when the operator named one", () => {
    expect(
      configuredModel({ LLM_MODEL: "gpt-test" } as unknown as NodeJS.ProcessEnv, [
        { model: "gemini-2.5-flash" },
      ], "gpt-4o-mini"),
    ).toBe("gpt-test");
  });

  it("uses the first configured route's model when LLM_MODEL is unset", () => {
    /* the bug: with GEMINI_API_KEY + GEMINI_MODEL and no LLM_MODEL, the
     * provider announced and requested gpt-4o-mini */
    expect(
      configuredModel({} as NodeJS.ProcessEnv, [{ model: "gemini-2.5-flash" }], "gpt-4o-mini"),
    ).toBe("gemini-2.5-flash");
  });

  it("falls back to the adapter default only when nothing is configured", () => {
    expect(configuredModel({} as NodeJS.ProcessEnv, [], "gpt-4o-mini")).toBe("gpt-4o-mini");
  });
});
