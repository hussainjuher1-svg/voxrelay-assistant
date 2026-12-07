/**
 * Phase 4 acceptance — BETTER NLU (NO LLM), tasks 1–7.
 *
 * Covers: training set shape, local statistical classifier (TF-IDF + LR),
 * rules/combination + clarifying questions, multi-language replies,
 * sentiment-driven tone/handoff, memory (ellipsis + repeat), and the
 * chat-log reply acceptance. Deterministic: seeded model in repo, fixed
 * harness, no LLM/API.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { classify } from "../src/server/assistant/rules/classify";
import { decideReply } from "../src/server/assistant/rules/reply";
import { loadIntents } from "../src/server/assistant/rules/load";
import { resetNluCache } from "../src/server/assistant/nlu/model";
import { analyzeSentiment } from "../src/server/assistant/nlu/sentiment";
import { detectLanguage } from "../src/server/assistant/understand/language";
import {
  runDialog,
  freshState,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

resetNluCache();

function readJsonl(rel: string): Array<{
  text: string;
  intent: string;
  src?: string;
}> {
  const p = path.join(process.cwd(), rel);
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function deps(): DialogDeps {
  return {
    store: new MemoryBookingStore(),
    handoff: async () => "t-1",
  };
}

const CID = "22222222-2222-4222-8222-222222222222";

async function send(
  text: string,
  historyUser: string[],
  state: ReturnType<typeof freshState>,
) {
  return runDialog(
    { text, historyUser: [...historyUser, text], lastAssistant: null, state, conversationId: CID },
    deps(),
  );
}

/* ------------------------------------------------------------------ */
/* Tasks 1–3: training set, classifier, combination                    */
/* ------------------------------------------------------------------ */

describe("Phase 4 (1–2): training set + statistical classifier", () => {
  const train = readJsonl("data/training/intents-train.jsonl");
  const held = readJsonl("data/training/intents-heldout.jsonl");

  it("training data: every real intent has ≥15 examples (slang/typos/romanized included)", () => {
    const byIntent = new Map<string, number>();
    for (const r of train) byIntent.set(r.intent, (byIntent.get(r.intent) ?? 0) + 1);
    // Phase 3E: the two health intents are answered by fixed safety text in
    // dialog/safety.ts and are never produced by reply variants, so they are
    // deliberately rule-only and absent from the statistical training set.
    const SAFETY_ONLY = new Set(["user_unwell", "medicine_question"]);
    const real = loadIntents()
      .map((i) => i.id)
      .filter((id) => !SAFETY_ONLY.has(id));
    for (const id of real) {
      expect(byIntent.get(id) ?? 0, `intent ${id}`).toBeGreaterThanOrEqual(15);
    }
    // romanized bn/hi + typo/fragment coverage present
    const texts = train.map((r) => r.text);
    expect(texts).toContain("kemon acho");
    expect(texts).toContain("namaste");
    expect(texts).toContain("gud nite");
    expect(texts).toContain("how to book");
  });

  it("held-out set was created up-front and has zero text overlap with train", () => {
    expect(held.length).toBeGreaterThanOrEqual(150);
    const trainTexts = new Set(train.map((r) => r.text));
    for (const r of held) expect(trainTexts.has(r.text), r.text).toBe(false);
  });

  it("retraining script + saved model exist in the repo", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["train:nlu"]).toBeTruthy();
    const model = readFileSync(
      path.join(process.cwd(), "src/server/assistant/nlu/model.json"),
      "utf8",
    );
    expect(model.length).toBeGreaterThan(1000);
    expect(JSON.parse(model).classes.length).toBeGreaterThanOrEqual(19);
  });

  it("overall intent accuracy ≥90% on the held-out set through classify()", () => {
    let ok = 0;
    for (const r of held) {
      if (classify(r.text).intent === r.intent) ok++;
    }
    const acc = ok / held.length;
    expect(acc).toBeGreaterThanOrEqual(0.9);
  });
});

describe("Phase 4 (3): rules + classifier combination", () => {
  it("rules win for exact high-confidence patterns", () => {
    const c = classify("how to book");
    expect(c.intent).toBe("booking_request");
    expect(c.matchedPattern).not.toBe("stat-classifier");
    const g = classify("hi");
    expect(g.intent).toBe("greeting");
    expect(g.source ?? "rules").toBe("rules");
  });

  it("R4: romanized Bengali/Hindi is answered by the rules, not guessed", () => {
    /* Before R4 these three were only reachable through the statistical
     * classifier. R4 ships romanized data files (nlu/romanized/*.yaml), so the
     * rules now recognise them directly — a documented behaviour change, and
     * the reason this assertion flipped. */
    const a = classify("kemon acho");
    expect(a.intent).toBe("how_are_you");
    /* matchedPattern reports the pattern that hit — here the romanized example
     * itself, since the as-typed pass is what scored it. */
    expect(a.matchedPattern === "kemon acho" || a.matchedPattern === "how are you").toBe(true);
    const b = classify("namaste");
    expect(b.intent).toBe("greeting");
    const c = classify("kaise ho aap");
    expect(c.intent).toBe("how_are_you");
    expect(c.source ?? "rules").toBe("rules");
  });

  it("both below threshold -> unknown with two clarify candidates", () => {
    const c = classify("i changed my mind entirely");
    expect(c.intent).toBe("unknown");
    expect(c.clarify).toBeDefined();
    expect(c.clarify).toHaveLength(2);
    const ids = new Set(loadIntents().map((i) => i.id));
    expect(ids.has(c.clarify![0])).toBe(true);
    expect(ids.has(c.clarify![1])).toBe(true);
    expect(c.clarify![0]).not.toBe("unknown");
  });

  it("machine asks 'Did you mean X or Y?' for a clarify-zone message", async () => {
    const r = await send("i changed my mind entirely", [], freshState());
    expect(r.text).toMatch(/Did you mean .+ or .+\?/);
    expect(r.debug.intent).toBe("unknown");
  });

  it("gibberish never gets a false-positive intent", () => {
    for (const g of ["asdfgh", ".....", "hs", "xqzvpt", "asdfghloop", ". . . . ."]) {
      expect(classify(g).intent, g).toBe("unknown");
      expect(classify(g).clarify, g).toBeUndefined();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Task 7: chat-log messages all get replies                           */
/* ------------------------------------------------------------------ */

describe("Phase 4 (7): every original chat-log message gets a reply", () => {
  const log = readJsonl("evals/transcripts/log-001.jsonl") as unknown as Array<{
    turn: number;
    user: string;
    expected_intent: string;
  }>;

  it("log has the original messages and all get non-empty replies", async () => {
    expect(log.length).toBeGreaterThanOrEqual(30);
    // every original chat-log message is represented in the training set
    const trainTexts = new Set(
      readJsonl("data/training/intents-train.jsonl").map((r) => r.text),
    );
    for (const row of log) {
      expect(trainTexts.has(row.user), `in train: ${row.user}`).toBe(true);
      const r = await send(row.user, [], freshState());
      expect(typeof r.text).toBe("string");
      expect(r.text.length, `turn ${row.turn}: ${row.user}`).toBeGreaterThan(10);
      expect(r.text).not.toMatch(/undefined|\[object/);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Task 5: sentiment                                                   */
/* ------------------------------------------------------------------ */

describe("Phase 4 (5): sentiment lexicon", () => {
  it("flags frustration, urgency and politeness", () => {
    const bad = analyzeSentiment("THIS IS USELESS!!!");
    expect(bad.strong).toBe(true);
    expect(bad.allCaps).toBe(true);
    const ok = analyzeSentiment("thank you so much, please help");
    expect(ok.strong).toBe(false);
    expect(ok.politeness).toBeGreaterThanOrEqual(2);
    const calm = analyzeSentiment("hello");
    expect(calm.strong).toBe(false);
    const urgent = analyzeSentiment("emergency, need an interpreter asap");
    expect(urgent.urgency).toBeGreaterThanOrEqual(2);
  });

  it("strong sentiment escalates the reply tone", () => {
    const d = decideReply({
      currentMessage: "you are stupid!!!",
      historyUserMessages: ["you are stupid!!!"],
      lastAssistantReply: null,
    });
    expect(d.intent).toBe("insult_frustration");
    expect(d.escalated).toBe(true);
  });

  it("strong frustration hands off one turn earlier (at 2, not 3)", async () => {
    const strong1 = "HM HM IT IS VERY BAD";
    const strong2 = "HM HM THIS IS VERY BAD";
    const r1 = await send(strong1, [], freshState());
    expect(r1.debug.intent).toBe("unknown");
    const r2 = await send(strong2, [strong1], r1.state);
    expect(r2.debug.intent).toBe("unknown");
    expect(r2.steps.some((s) => s.action === "handoff")).toBe(true);

    // neutral control: two plain unknowns do NOT hand off yet
    const n1 = await send("pardon me", [], freshState());
    const n2 = await send("come again please", ["pardon me"], n1.state);
    expect(n2.steps.some((s) => s.action === "handoff")).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Task 4: multi-language                                              */
/* ------------------------------------------------------------------ */

describe("Phase 4 (4): language detection + translated variants", () => {
  it("detects by script and by romanized common words", () => {
    expect(detectLanguage("হ্যালো, কেমন আছেন?")).toBe("bn");
    expect(detectLanguage("नमस्ते, कैसे हैं?")).toBe("hi");
    expect(detectLanguage("مرحبا بالعالم")).toBe("ar");
    expect(detectLanguage("Hello, how do I book an interpreter?")).toBe("en");
    expect(detectLanguage("kemon acho")).toBe("bn");
    expect(detectLanguage("namaste doston")).toBe("hi");
    expect(detectLanguage("")).toBe("en");
  });

  it("Bengali greeting replies in Bengali without the English note", async () => {
    const r = await send("হ্যালো", [], freshState());
    expect(r.text).toMatch(/[\u0980-\u09FF]/);
    expect(r.text).not.toContain("Answering in English");
  });

  it("Hindi greeting replies in Hindi", async () => {
    const r = await send("नमस्ते", [], freshState());
    expect(r.text).toMatch(/[\u0900-\u097F]/);
    expect(r.text).not.toContain("Answering in English");
  });

  it("non-English input without translated variants -> English + short note", async () => {
    const r = await send("booking kivabe korbo", [], freshState());
    expect(r.text).toContain("(Answering in English for now.)");
    expect(r.debug.intent).toBe("booking_request");
  });
});

/* ------------------------------------------------------------------ */
/* Task 6: memory — ellipsis / pronouns / repeat                       */
/* ------------------------------------------------------------------ */

describe("Phase 4 (6): memory", () => {
  it('"what about phone?" after an interpretation answer is answered from the settings entry', async () => {
    const a = await send("what is interpretation", [], freshState());
    // R2.1: the definition route is in the step log (`route_precedence`); the
    // reported intent stays the rules-engine label of the transcripts.
    expect(a.debug.intent).toBe("unknown");
    /* R6.4 changed what the right answer is here. The old wiring resolved the
     * ellipsis to "phone interpretation" and BM25 then returned "Modes of
     * interpreting" — consecutive/simultaneous/sight translation, which is not
     * what "what about phone?" asks. A setting word now goes to the entry that
     * defines the settings, and the answer is required to mention phone. */
    const b = await send("what about phone?", ["what is interpretation"], a.state);
    expect(b.text).toMatch(/Source:/);
    expect(b.text).toMatch(/phone/i);
    expect(b.text).toMatch(/setting/i);
    expect(b.text).not.toMatch(/simultaneous/i);
  });

  it('"what about cost?" still resolves through the ellipsis path', async () => {
    const a = await send("what is interpretation", [], freshState());
    const b = await send("what about cost?", ["what is interpretation"], a.state);
    const ell = b.steps.find((s) => s.action === "ellipsis_query");
    expect(ell?.note).toMatch(/cost/);
    expect(b.text).toMatch(/Source:/);
  });

  it('"what does that mean?" answers the context entry (not a terminology prompt)', async () => {
    const a = await send("what is interpretation", [], freshState());
    const b = await send("what does that mean", ["what is interpretation"], a.state);
    const ell = b.steps.find((s) => s.action === "ellipsis_query");
    expect(ell?.note).toBe("meaning of interpretation");
    expect(b.text).not.toContain("Which term or topic should I explain?");
    expect(b.text).toMatch(/Source:/);
  });

  it('"repeat" resends the last answer, shorter', async () => {
    const a = await send("what is interpretation", [], freshState());
    const full = a.text;
    const b = await send("repeat", ["what is interpretation"], a.state);
    expect(b.debug.intent).toBe("meta_style");
    expect(b.text.length).toBeLessThan(full.length);
    expect(b.text.length).toBeGreaterThan(20);
    // repeat still carries the substance of the answer
    expect(b.text.toLowerCase()).toContain("interpret");
  });
});
