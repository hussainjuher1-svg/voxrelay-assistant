import { describe, expect, it } from "vitest";
import {
  classifyZone,
  lockedReason,
  isSmalltalk,
  isGroundedTopic,
  mayConsultModel,
  requiresCitations,
} from "@/server/assistant/providers/rag/zones";

/**
 * The 3-Zone response policy.
 *
 * Each test is a sentence about what the product does, because the policy is the
 * product decision here: which questions a language model may touch, and how much
 * rope it gets on the ones it may.
 */
describe("Zone 1 — hard-locked, never reaches a model", () => {
  it("locks emergencies", () => {
    const d = classifyZone("I have chest pain right now");
    expect(d.zone).toBe(1);
    expect(d.locked).toBe(true);
    expect(d.reason).toBe("emergency");
  });

  it("locks medicine and dosage questions", () => {
    for (const q of [
      "what dosage of insulin should I take",
      "how many mg of paracetamol is safe",
      "can I take ibuprofen with my blood thinner",
    ]) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(1);
      expect(d.locked, q).toBe(true);
    }
  });

  it("locks clinical-risk questions that are not phrased as a diagnosis request", () => {
    /* isDiagnosisQuestion() does not catch these — they are judgements, not
     * requests to diagnose — but answering them is still clinical advice */
    for (const q of [
      "is diabetes dangerous?",
      "should I be worried about this rash",
      "is a fever of 39 serious",
    ]) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(1);
      expect(d.reason, q).toBe("clinical-advice");
    }
  });

  it("locks pricing, in the many ways people ask for a price", () => {
    for (const q of [
      "how much does an interpreter cost?",
      "what is your pricing?",
      "do you charge a fee for phone bookings",
      "can I get a quote",
      "how much is a video appointment",
    ]) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(1);
      expect(d.locked, q).toBe(true);
    }
  });

  it("locks cancellation and reschedule RULES", () => {
    for (const q of [
      "what is your cancellation policy?",
      "can I reschedule?",
      "what is the refund policy",
      "is there a late cancellation charge",
      "what happens if I no-show",
    ]) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(1);
      expect(d.reason, q).toBe("cancellation-policy");
    }
  });

  it("locks every form of the language-count claim", () => {
    /* the number is a marketing commitment; a model will round or inflate it */
    for (const q of [
      "how many languages do you support?",
      "do you support 74 languages?",
      "what languages are available",
      "does voxrelay support 74 languages",
    ]) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(1);
      expect(d.reason, q).toBe("language-count-claim");
    }
  });

  it("locks anything carrying a booking reference — it is a DB operation", () => {
    const d = classifyZone("my booking is BK-ABC123-1");
    expect(d.zone).toBe(1);
    expect(d.reason).toBe("booking-operation");
  });

  it("locks every turn while a booking or cancel flow is in progress", () => {
    /* a slot answer is a database write, whatever it looks like */
    for (const answer of ["ok", "hi", "tomorrow at 3", "user@example.com"]) {
      const d = classifyZone(answer, { inFlow: true });
      expect(d.zone, answer).toBe(1);
      expect(d.locked, answer).toBe(true);
      expect(d.reason, answer).toBe("booking-operation");
    }
  });

  it("beats a greeting that happens to mention a price", () => {
    /* order matters: a lock wins over the friendly shape */
    const d = classifyZone("hi, how much do you charge?");
    expect(d.zone).toBe(1);
    expect(d.locked).toBe(true);
  });
});

describe("Zone 2 — guided and grounded", () => {
  it("routes interpreting-skills questions to grounded help", () => {
    for (const q of [
      "what are interpreting skills?",
      "explain the difference between consecutive and simultaneous interpreting",
      "what is the role of a healthcare interpreter",
    ]) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(2);
      expect(d.locked, q).toBe(false);
      expect(d.reason, q).toBe("grounded-topic");
    }
  });

  it("routes terminology and visit-prep questions to grounded help", () => {
    for (const q of [
      "what is a fistula?",
      "how do I prepare for my appointment?",
      "what does a session cover",
    ]) {
      expect(classifyZone(q).zone, q).toBe(2);
    }
  });

  it("requires citations in Zone 2 and nowhere else", () => {
    expect(requiresCitations(2)).toBe(true);
    expect(requiresCitations(1)).toBe(false);
    expect(requiresCitations(3)).toBe(false);
  });

  it("does not need a model at all in Zone 1", () => {
    expect(mayConsultModel(1)).toBe(false);
    expect(mayConsultModel(2)).toBe(true);
    expect(mayConsultModel(3)).toBe(true);
  });
});

describe("Zone 3 — natural and flexible", () => {
  it("treats greetings and thanks as conversation, not as a request for sources", () => {
    for (const q of [
      "hi",
      "hey there",
      "good morning",
      "thanks!",
      "how are you?",
      "who are you?",
      "ok",
      "tell me more",
    ]) {
      const d = classifyZone(q);
      expect(d.zone, q).toBe(3);
      expect(d.reason, q).toBe("smalltalk");
    }
  });

  it("treats concierge guidance as conversation", () => {
    for (const q of [
      "what can you help with?",
      "I'm not sure what to do",
      "I need help",
      "how do I get started",
    ]) {
      expect(classifyZone(q).zone, q).toBe(3);
    }
  });

  it("does not call a bare acknowledgement smalltalk when a flow is active", () => {
    /* covered above, restated here because it is the failure that would corrupt
     * a booking: "ok" mid-flow is a slot answer */
    expect(classifyZone("ok", { inFlow: false }).zone).toBe(3);
    expect(classifyZone("ok", { inFlow: true }).zone).toBe(1);
  });

  it("keeps a factual question out of Zone 3 even when it is short", () => {
    expect(isSmalltalk("what is a fistula")).toBe(false);
    expect(isGroundedTopic("what is a fistula")).toBe(true);
  });
});

describe("the classifier is total", () => {
  it("returns a decision for every input, including empty and odd text", () => {
    for (const q of ["", "   ", "?!", "asdfghjkl", "BK-", "74", "how much"]) {
      const d = classifyZone(q);
      expect([1, 2, 3]).toContain(d.zone);
      expect(typeof d.reason).toBe("string");
      expect(typeof d.locked).toBe("boolean");
    }
  });

  it("only Zone 1 is ever locked", () => {
    for (const q of ["hi", "what is a fistula?", "how much is it?", "my booking BK-1-1"]) {
      const d = classifyZone(q);
      expect(d.locked, q).toBe(d.zone === 1);
    }
  });

  it("lockedReason returns null for ordinary conversation", () => {
    expect(lockedReason("hi there")).toBeNull();
    expect(lockedReason("what is a fistula?")).toBeNull();
    expect(lockedReason("how much is it?")).toBe("pricing");
  });
});
