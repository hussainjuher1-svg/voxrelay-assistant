/**
 * R21 — GENERAL PRACTICAL HELP IS ZONE 3, AND A HARD QUESTION IS NOT A TICKET.
 *
 * Live testing produced two complaints that are the same bug seen from two sides:
 *
 *   1. "how to go to the hospital", "what should I bring to my visit" and
 *      "can I park at the hospital" did not get a helpful answer. They are not
 *      clinical, not policy and not terminology — they are the ordinary
 *      logistics of turning up somewhere.
 *
 *   2. When they went wrong, the reply was the canned "Sorry — that didn't work
 *      on my side" and a `tool_failed` ticket.
 *
 * CAUSE 1 (the classifier). `GROUNDED_TOPIC` contains `prepar*`, `visit` and
 * `appointment`, so "what should I bring to my visit" classified as Zone 2.
 * Zone 2 requires retrieved chunks and a `Source:` citation; no approved file
 * can say what to put in your bag, so `collectGrounding` found zero, `synthesize`
 * returned `no-grounding`, and the model — the only thing that could have
 * answered usefully — was never consulted. The user got a leftover keyword
 * fragment or a disclaimer.
 *
 * CAUSE 2 (the failure path). The run loop's `!result.ok` branch filed a real
 * `tool_failed` ticket for ANY tool, including `search_knowledge` — a read.
 *
 * The fix is a boundary, and every test below is about the boundary: practical
 * help moves to Zone 3, while Zone 1 (price, dose, clinical, human, policy,
 * language count) and Zone 2 (terminology, the profession, visit PREPARATION as
 * a skill) must not move at all. A test that only checked the first half would
 * pass just as well if the classifier had simply stopped classifying.
 */
import { describe, expect, it } from "vitest";
import {
  classifyZone,
  isPracticalLogistics,
  requiresCitations,
} from "@/server/assistant/providers/rag/zones";
import {
  mergeWithDeterministic,
  synthesize,
} from "@/server/assistant/providers/rag/synthesizer";
import { ZONE3_SYSTEM_PROMPT } from "@/server/assistant/providers/rag/prompt";
import { freshState, runDialog, type DialogDeps, type DialogState } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";

/* ------------------------------------------------------------------ */
/* 1. The classifier moves the practical questions, and only those     */
/* ------------------------------------------------------------------ */

describe("R21 — practical visit logistics reach Zone 3", () => {
  const PRACTICAL = [
    "how to go to the hospital",
    "what should I bring to my visit",
    "how do I get to my appointment",
    "how early should I arrive",
    "what should I wear to the hospital",
    "can I park at the hospital",
    "where do I check in when I arrive",
  ];

  it("classifies every practical logistics question as Zone 3", () => {
    for (const q of PRACTICAL) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(3);
      expect(d.locked, q).toBe(false);
      /* Zone 3 must not be asked for a citation — that requirement is what
       * discarded the model's helpful answer in the first place */
      expect(requiresCitations(d.zone), q).toBe(false);
    }
  });

  it("does not require a `Source:` citation for a practical answer", () => {
    for (const q of PRACTICAL) {
      expect(isPracticalLogistics(q), q).toBe(true);
    }
  });

  it("never routes a practical question to Zone 2, whose grounding would fail", () => {
    for (const q of PRACTICAL) {
      const d = classifyZone(q);
      expect(d.reason, q).not.toBe("grounded-topic");
    }
  });
});

/* ------------------------------------------------------------------ */
/* 2. The safety surface does NOT move                                 */
/* ------------------------------------------------------------------ */

describe("R21 — the Zone 1 lock and Zone 2 grounding are untouched", () => {
  it("keeps locking money, doses, clinical judgement, humans and policy", () => {
    const locked: Array<[string, string]> = [
      ["how much does parking cost", "pricing"],
      ["is there a fee for an on-site visit", "pricing"],
      ["what is the dosage of insulin for a child", "medicine"],
      ["is diabetes dangerous", "clinical-advice"],
      ["can I talk to a human about parking", "human-escalation"],
      ["how does cancellation work", "cancellation-policy"],
      ["how many languages do you support", "language-count-claim"],
    ];
    for (const [q, reason] of locked) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(1);
      expect(d.locked, q).toBe(true);
      expect(d.reason, q).toBe(reason);
    }
  });

  it("keeps grounded TERMINOLOGY in Zone 2", () => {
    /* The distinction that makes the fix safe: a question about the profession
     * wears a logistics cue ("what should a medical interpreter wear") but has
     * no visit context, so it stays a Zone 2 question about the job. */
    for (const q of [
      "what is a fistula",
      "what does triage mean",
      "what does a session cover",
      "how do I prepare for my appointment",
      "what should a medical interpreter wear",
      "explain consecutive interpreting",
    ]) {
      expect(classifyZone(q).zone, q).toBe(2);
    }
  });

  it("names `parking cost` as pricing even though it is also logistics", () => {
    /* the near-miss that would be a real harm if it slipped: the logistics
     * predicate must never outrank the price lock */
    expect(classifyZone("how much does parking cost").zone).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* 3. The model is actually consulted, and its answer is kept          */
/* ------------------------------------------------------------------ */

/** A provider that records whether it was asked, and answers plainly. */
function recordingModel(answer: string) {
  const asked: string[] = [];
  const provider = {
    name: "recording-model",
    async *stream(request: { meta?: Record<string, unknown> }) {
      /* `rawCompletion` marks the synthesizer's own call — that is the one that
       * counts as "the model was consulted" for this turn */
      if (request.meta?.rawCompletion === true) asked.push(String(request.meta?.userTextRaw ?? ""));
      yield answer;
    },
  };
  return { provider: provider as never, asked };
}

describe("R21 — a practical question reaches the model and keeps its answer", () => {
  it("synthesizes Zone 3 for 'what should I bring to my visit'", async () => {
    const { provider, asked } = recordingModel(
      "Good question — bring your ID, your insurance card if you have one, and a list of any medicines you take.",
    );
    const out = await synthesize(provider, "what should I bring to my visit", {
      deterministic: "I don't have that information.",
    });
    expect(out.ok, "a practical question must not be refused").toBe(true);
    if (!out.ok) throw new Error(`refused: ${out.reason}`);
    expect(out.zone).toBe(3);
    expect(asked.length, "the model was never consulted").toBeGreaterThan(0);
    expect(out.text).toMatch(/insurance card/i);
  });

  it("does not fall back to a handoff apology for a practical question", async () => {
    const { provider } = recordingModel("Arriving about fifteen minutes early usually helps.");
    const merged = await mergeWithDeterministic(provider, "how early should I arrive", {
      deterministic: "Sorry — that didn't work on my side, and I don't want to guess.",
      deterministicSettled: false,
    });
    expect(merged.synthesized, "the model's answer was discarded").toBe(true);
    expect(merged.text).not.toMatch(/didn't work on my side/i);
    expect(merged.text).toMatch(/fifteen minutes/i);
  });

  it("still refuses to consult a model for a Zone 1 turn", async () => {
    const { provider, asked } = recordingModel("It costs about $40.");
    const out = await synthesize(provider, "how much does parking cost", {
      deterministic: "I won't guess at a price.",
    });
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.reason).toBe("zone-locked");
    expect(asked, "Zone 1 must never reach a model").toHaveLength(0);
  });

  it("still discards a Zone 3 answer that invents a Source line", async () => {
    const { provider } = recordingModel("Bring your ID.\n\nSource: somebody's blog");
    const out = await synthesize(provider, "what should I bring to my visit", {
      deterministic: "I don't have that information.",
    });
    expect(out.ok).toBe(false);
    expect(out.ok === false && out.reason).toBe("invented-citation");
  });
});

/* ------------------------------------------------------------------ */
/* 4. The prompt asks for help, and still forbids invention            */
/* ------------------------------------------------------------------ */

describe("R21 — the Zone 3 prompt is helpful without being permissive", () => {
  it("tells the model to answer practical questions rather than escalate them", () => {
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/practical/i);
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/do not refuse these/i);
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/what to bring|preparing for an appointment/i);
  });

  it("keeps every prohibition that matters", () => {
    /* the fixed, non-negotiable list — a warm reply may not invent these */
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/no prices/i);
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/certification|qualification/i);
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/cancellation or reschedule rules/i);
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/no diagnosis/i);
    expect(ZONE3_SYSTEM_PROMPT).toMatch(/Do NOT add a `Source:` line/);
  });

  it("does not instruct the model to pass a practical question to the team", () => {
    /* the exact sentence that produced the handoff behaviour */
    expect(ZONE3_SYSTEM_PROMPT).not.toMatch(
      /say plainly that you will get them a precise answer or pass them to the team/i,
    );
  });
});

/* ------------------------------------------------------------------ */
/* 5. A failed knowledge READ degrades; a failed WRITE still escalates */
/* ------------------------------------------------------------------ */

const CID = "55555555-5555-4555-8555-555555555555";

function session(inject?: Record<string, unknown>) {
  const handoffs: Array<{ reason: string }> = [];
  const deps: DialogDeps = {
    store: new MemoryBookingStore(),
    now: () => new Date(2026, 11, 6, 10, 0, 0),
    handoff: async (a) => {
      handoffs.push(a);
      return `t-${handoffs.length}`;
    },
    ...(inject ? { injectResults: inject } : {}),
  } as DialogDeps;
  let state: DialogState = freshState();
  let history: string[] = [];
  return {
    handoffs,
    get state() {
      return state;
    },
    async send(text: string) {
      const out = await runDialog(
        { text, historyUser: [...history, text], lastAssistant: null, state, conversationId: CID },
        deps,
      );
      state = out.state;
      history = [...history, text];
      return out;
    },
  };
}

describe("R21 — a knowledge read failure is not a ticket", () => {
  it("degrades a failed search_knowledge to an honest miss, with no handoff", async () => {
    const s = session({ search_knowledge: { ok: false } });
    const out = await s.send("what should I bring to my visit");
    expect(s.handoffs, "a failed read must not file a ticket").toHaveLength(0);
    expect(out.text).toMatch(/don't have|approved material|isn't in/i);
    expect(out.text).not.toMatch(/didn't work on my side|passed this to the team/i);
  });

  it("keeps the ticket for a FAILED WRITE, which needs a human", async () => {
    /* the other half of the rule, asserted here so a future "simplification"
     * cannot quietly turn a half-written appointment into a shrug */
    const s = session({ create_booking: { ok: false } });
    for (const t of [
      "book an interpreter",
      "Spanish",
      "tomorrow at 2pm",
      "video",
      "yes",
      "Rahim",
      "01712345678",
      "yes",
      "yes",
      "yes",
      "yes",
      "yes",
    ]) {
      await s.send(t);
    }
    expect(s.handoffs.length, "a failed booking write must reach a human").toBeGreaterThanOrEqual(1);
    expect(s.handoffs[0]?.reason).toBe("tool_failed");
  });
});
