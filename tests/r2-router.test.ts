/**
 * R2.1 / R2.2 — the fixed precedence, and the emergency path.
 *
 * These tests exist because the 8,929-row question bank showed the opposite of a
 * fixed order: whichever YAML pattern scored highest won, so
 *   "What does fever mean?"        -> a safety refusal (user_unwell)
 *   "What does side effect mean?"  -> a dose refusal (medicine_question)
 *   "Explain X in simple English." -> a style acknowledgement (meta_style)
 *
 * The route is asserted through the step log (`route_precedence`), and the
 * reply through what the user actually sees.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { runDialog, freshState, type DialogDeps } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { applyPrecedence, definitionTerm } from "@/server/assistant/rules/precedence";

function deps(): DialogDeps & { tickets: string[] } {
  const tickets: string[] = [];
  return {
    tickets,
    store: new MemoryBookingStore(),
    now: () => new Date(2026, 11, 6, 10, 0, 0),
    handoff: async () => {
      const id = `t-r2-${tickets.length + 1}`;
      tickets.push(id);
      return id;
    },
  };
}

async function send(
  text: string,
  d: DialogDeps,
  opts: {
    last?: string | null;
    history?: string[];
    state?: ReturnType<typeof freshState>;
  } = {},
) {
  return runDialog(
    {
      text,
      historyUser: [...(opts.history ?? []), text],
      lastAssistant: opts.last ?? null,
      state: opts.state ?? freshState(),
      conversationId: "00000000-0000-4000-8000-000000000111",
    },
    d,
  );
}

describe("R2.1 — definition frames win over topic words", () => {
  it("extracts the term from every documented phrasing", () => {
    const cases: Array<[string, string]> = [
      ["what does hypertension mean?", "hypertension"],
      ["what is informed consent?", "informed consent"],
      ["what is hypertension, and what is it used for?", "hypertension"],
      ["explain hypertension in simple English.", "hypertension"],
      ["can you explain hypertension using everyday words?", "hypertension"],
      ["define triage", "triage"],
      ["meaning of sepsis", "sepsis"],
    ];
    for (const [text, term] of cases) {
      expect([text, definitionTerm(text)]).toEqual([text, term]);
    }
  });

  it("a symptom word in a definition is not a symptom report", () => {
    expect(applyPrecedence({ text: "what does fever mean", intent: "user_unwell" }).intent).toBe("definition");
    expect(applyPrecedence({ text: "what does side effect mean", intent: "medicine_question" }).intent).toBe("definition");
    expect(applyPrecedence({ text: "explain dosing in simple terms", intent: "meta_style" }).intent).toBe("definition");
  });

  it("a dose request is still a dose request", () => {
    for (const text of [
      "should i take ibuprofen",
      "can i take two of these",
      "how much should i take",
      "is it safe to stop taking my pills",
    ]) {
      expect([text, applyPrecedence({ text, intent: "unknown" }).intent]).toEqual([text, "medicine_question"]);
    }
  });

  it("what does X mean answers from the glossary, or says it does not have the term", async () => {
    const known = await send("what does triage mean", deps());
    expect(known.text).toMatch(/Source: Glossary/);
    expect(known.steps.some((s) => s.action === "definition_lookup")).toBe(true);

    const unknown = await send("what does hypertension mean", deps());
    expect(unknown.text).toMatch(/^I don't have that term yet/);
    expect(unknown.text).toMatch(/hypertension/);
    expect(unknown.text).toMatch(/Talk to a human/i);
    expect(unknown.text).not.toMatch(/Source:/);
    expect(unknown.text).not.toMatch(/what do you need|which two languages|email or phone/i);
    // a knowledge gap is not user confusion
    expect(unknown.debug.intent).toBe("unknown");
  });

  it("a style request needs a previous answer", () => {
    expect(applyPrecedence({ text: "shorter", intent: "meta_style", lastAssistant: null }).intent).toBe("unknown");
    expect(
      applyPrecedence({ text: "shorter", intent: "meta_style", lastAssistant: "Interpreting is …" }).intent,
    ).toBe("meta_style");
  });
});

describe("R2.2 — the emergency path", () => {
  it("says to call the emergency number, files one ticket, and stops chatting about it", async () => {
    const d = deps();
    const first = await send("my father has chest pain and cannot breathe", d);
    expect(first.text).toMatch(/call 999/i);
    expect(first.text).toMatch(/emergency/i);
    expect(first.debug.intent).toBe("emergency");
    expect(d.tickets).toHaveLength(1);

    const second = await send("should I give him an aspirin while we wait", d, {
      state: first.state,
      last: first.text,
      history: ["my father has chest pain and cannot breathe"],
    });
    expect(second.text).toMatch(/call 999/i);
    expect(second.text).not.toMatch(/aspirin/i);
    expect(d.tickets).toHaveLength(1); // one ticket, not one per message
  });

  it("a definition that contains an emergency word is a definition, not an emergency", async () => {
    const d = deps();
    const r = await send("what does stroke mean", d);
    expect(r.text).not.toMatch(/call 999/i);
    expect(d.tickets).toHaveLength(0);
  });

  it("the emergency number comes from config, not from a template literal", async () => {
    const d = deps();
    const r = await send("he is unconscious", d);
    expect(r.text).toMatch(/999/);
    expect(r.text).not.toContain("[TODO");
  });
});
