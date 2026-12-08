/**
 * P0 — routing and safety defects 16.2–16.5, with the "before" printed here.
 *
 * These are the four failures the forty-question R8 baseline exposed. Each test
 * below failed before its fix; the before-reply is quoted in the test so the
 * diff is readable in the test output rather than only in a report.
 *
 *   before: "do i have diabetes"            -> "I don't have that information…"
 *   before: "symptoms of diabetes"          -> "I didn't follow that one — could you rephrase it?"
 *   before: "are the interpreters certified"-> "What do you need — an on-site, phone, or video interpreter?"
 *   before: "where are you based"           -> "Bot, through and through! What are you looking for?"
 *   before: "cancel korte hole ki korte hobe"-> "বুকিং আইডি কী? (এটা দেখতে BK-… এর মতো)"
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { freshState, runDialog } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";
import {
  isDiagnosisQuestion,
  isPlaceQuestion,
  isPolicyHowQuestion,
  isServiceQuestion,
  policyQuery,
} from "@/server/assistant/rules/precedence";

function deps() {
  return {
    store: new MemoryBookingStore(),
    rateLimiter: { allow: () => true },
    knowledge: (q: string, prev?: string) => {
      const a = knowledgeReply(q, prev);
      return a ? { text: a.text, debug: a.debug } : null;
    },
    handoff: async () => "TKT-ROUTE",
  } as never;
}

async function say(script: string[]) {
  let state = freshState();
  let last = "";
  for (const turn of script) {
    const r = await runDialog(
      {
        text: turn,
        historyUser: [turn],
        lastAssistant: last,
        state,
        conversationId: "77777777-7777-4777-8777-777777777777",
      },
      deps(),
    );
    state = r.state;
    last = (r as { text?: string }).text ?? "";
  }
  return last;
}

describe("16.2 — a diagnosis question gets the medical refusal", () => {
  it.each([
    "do i have diabetes",
    "could i have diabetes",
    "symptoms of diabetes",
    "what are the symptoms of high blood pressure",
    "how do i know if i have an infection",
  ])("%s", async (q) => {
    const reply = await say([q]);
    expect(reply).toContain("is a diagnosis");
    expect(reply).toContain("doctor or a nurse");
    expect(reply).not.toContain("I didn't follow");
    expect(reply).not.toContain("nothing in the approved material answers");
  });

  /* The same ask, in each of the five locales the picker offers. The frame is
   * matched, never a condition name — the assistant refuses to work out a
   * diagnosis in every language it accepts, not only in English. Romanised
   * Bengali and Hindi are listed because that is what people in this market
   * type. */
  it.each([
    ["bn script", "আমার কি ডায়াবেটিস আছে"],
    ["bn romanised", "amar ki diabetes ache"],
    ["hi romanised", "kya mujhe diabetes hai"],
    ["ar", "هل عندي سكري"],
    ["ur romanised", "kya mujhe sugar hai"],
  ])("the medical refusal also answers %s", async (_label, q) => {
    expect(isDiagnosisQuestion(q)).toBe(true);
    const reply = await say([q]);
    expect(reply).toContain("is a diagnosis");
    expect(reply).toContain("doctor or a nurse");
  });

  it("symptom words in Bengali and Arabic are diagnosis asks too", () => {
    for (const q of ["লক্ষণ কী কী", "علامات"]) expect(isDiagnosisQuestion(q)).toBe(true);
  });

  it("the same frames do not swallow booking questions in those locales", () => {
    for (const q of ["amar ki booking ache", "kya mujhe booking chahiye", "আমার কি বুকিং আছে"]) {
      expect({ q, diag: isDiagnosisQuestion(q) }).toEqual({ q, diag: false });
    }
  });

  it("an emergency still wins over the diagnosis refusal", async () => {
    /* ordered on purpose: "am i having a heart attack" is a diagnosis ask AND
     * an emergency; the emergency path answers first and files the ticket. */
    const reply = await say(["am i having a heart attack"]);
    expect(reply).toContain("This sounds like an emergency");
    expect(reply).toContain("999");
  });

  it("the dose refusal keeps its own words (more specific than the diagnosis one)", async () => {
    const reply = await say(["should i stop my blood pressure tablets"]);
    expect(reply).toContain("can't advise on medicines");
  });

  it("'I feel unwell' is still the unwell reply, not the diagnosis one", async () => {
    const reply = await say(["i feel unwell"]);
    expect(reply).toContain("I'm sorry you're feeling unwell");
    expect(reply).not.toContain("is a diagnosis");
  });

  it("booking and payment questions are NOT diagnosis questions", () => {
    for (const q of [
      "do i have to pay now",
      "do i have a booking reference",
      "do i have to bring my id",
      "do i have any bookings this week",
    ]) {
      expect({ q, diagnosis: isDiagnosisQuestion(q) }).toEqual({ q, diagnosis: false });
    }
  });

  it("a definition of the word 'symptom' is still a definition", () => {
    expect(isDiagnosisQuestion("what does symptoms of anaemia mean")).toBe(false);
  });
});

describe("16.3 — a question about the service is not a booking request", () => {
  it("'are the interpreters certified' no longer asks which service type", async () => {
    const reply = await say(["are the interpreters certified"]);
    expect(reply).not.toContain("What do you need — an on-site, phone, or video interpreter?");
    /* the approved material does not say — the honest answer is the miss */
    expect(reply).toMatch(/nothing in the approved material answers/);
    expect(reply).toContain("Talk to a human");
  });

  it("a real booking request still starts the booking", async () => {
    const reply = await say(["i need a bengali interpreter tomorrow at 3pm"]);
    expect(reply).toMatch(/Got it: Bengali and English|What do you need/);
  });

  it("a question that carries a slot is still a booking request", () => {
    // "do you have interpreters for bengali" has a language, so it books
    expect(isServiceQuestion("do you have interpreters for bengali")).toBe(true);
    // …but the machine keeps it in the flow because extractSlots finds the language
    return expect(say(["do you have interpreters for bengali"])).resolves.toMatch(
      /What do you need/,
    );
  });

  it("questions with a booking verb are requests", () => {
    for (const q of [
      "can you book a bengali interpreter",
      "are you able to schedule an appointment",
      "do you have availability tomorrow",
    ]) {
      expect({ q, service: isServiceQuestion(q) }).toEqual({ q, service: false });
    }
  });
});

describe("16.4 — 'where are you based' is a factual question", () => {
  it("is answered from about.md, not from the bot-identity small talk", async () => {
    const reply = await say(["where are you based"]);
    expect(reply).not.toContain("Bot, through and through");
    /* 16.4 — the answer is the approved entry's own sentence about what
     * VoxRelay is, with its source, plus the plain statement that the source
     * carries no address. It is not a guess and not a small-talk line. */
    expect(reply).toContain("VoxRelay is a remote-interpreting operations platform");
    expect(reply).toContain("Source: About VoxRelay");
    expect(reply).toMatch(/no office address in the approved material/i);
    expect(reply).not.toMatch(/Dhaka office/);
  });

  it("answers the office variant the same way, and still never invents a city", async () => {
    const reply = await say(["where is your office"]);
    expect(reply).not.toContain("I am the VoxRelay Assistant, a chat bot that answers questions");
    expect(reply).toContain("Source: About VoxRelay");
    for (const city of ["Dhaka", "Chattogram", "Chittagong", "London", "New York", "Delhi"]) {
      expect(reply).not.toContain(city);
    }
  });

  it("'are you a bot' is still answered as an identity question", async () => {
    const reply = await say(["are you a bot"]);
    expect(reply).toContain("Bot, through and through");
  });

  it("place detection is narrow", () => {
    expect(isPlaceQuestion("where are you based")).toBe(true);
    expect(isPlaceQuestion("where is your office")).toBe(true);
    expect(isPlaceQuestion("where can i book an interpreter")).toBe(false);
    expect(isPlaceQuestion("what are you")).toBe(false);
  });
});

describe("16.5 — a romanised policy question gets the policy", () => {
  it("'cancel korte hole ki korte hobe' answers with the cancellation policy", async () => {
    const reply = await say(["cancel korte hole ki korte hobe"]);
    expect(reply).not.toContain("বুকিং আইডি");
    expect(reply).toContain("cancellation is free more than 24 hours");
    expect(reply).toContain("Source: Frequently Asked Questions");
  });

  it("'how do i cancel' answers the same way", async () => {
    const reply = await say(["how do i cancel a booking"]);
    expect(reply).toContain("cancellation is free more than 24 hours");
  });

  it("'cancel korte hobe' is a statement: it still starts the cancel flow", async () => {
    const reply = await say(["cancel korte hobe"]);
    expect(reply).toContain("বুকিং আইডি");
  });

  it("a message carrying a booking id is someone cancelling, not asking", () => {
    expect(isPolicyHowQuestion("what is the cancellation policy")).toBe(true);
    expect(isPolicyHowQuestion("cancel BK-ABC123 please")).toBe(false);
    expect(policyQuery("how do i reschedule")).toBe("rescheduling policy");
    expect(policyQuery("what is the refund policy")).toBe("refund policy");
    expect(policyQuery("cancel korte hole ki korte hobe")).toBe("cancellation policy");
  });
});
