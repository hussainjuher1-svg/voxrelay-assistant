/**
 * Phase 3B regression tests — one test per real-log failure fix.
 * Companion to scripts/phase3b-acceptance.ts (per-message transcript replay).
 */
import { describe, it, expect } from "vitest";
import {
  runDialog,
  freshState,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import type { DialogState } from "../src/server/assistant/dialog/state";
import { detectTone } from "../src/server/assistant/rules/normalize";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";
import { classify } from "../src/server/assistant/rules/classify";
import {
  TOPICS,
  detectNegation,
  stripMentions,
} from "../src/server/assistant/dialog/negation";
import {
  sampleReview,
  getKnowledge,
} from "../src/server/assistant/knowledge/loader";
import {
  loadOffers,
  matchOffer,
  isContinuationWord,
  pickStyle,
  toSteps,
  loadUiPaths,
} from "../src/server/assistant/dialog/phase3b";

const NOW = new Date(2026, 11, 6, 10, 0, 0);

function convo() {
  const deps: DialogDeps = {
    store: new MemoryBookingStore(),
    now: () => NOW,
    handoff: async () => "t-test",
  };
  let state: DialogState = freshState();
  let history: string[] = [];
  let last: string | null = null;
  return async (text: string) => {
    const r = await runDialog(
      {
        text,
        historyUser: [...history, text],
        lastAssistant: last,
        state,
        conversationId: "11111111-1111-4444-8111-111111111111",
      },
      deps,
    );
    history.push(text);
    state = r.state;
    last = r.text;
    return { ...r, state };
  };
}

describe("fix 1: (SAMPLE) moved to front-matter flag", () => {
  it("no knowledge answer contains (SAMPLE)", () => {
    const { entries } = getKnowledge();
    expect(entries.length).toBeGreaterThan(15);
    for (const e of entries) {
      expect(e.answer).not.toContain("(SAMPLE)");
    }
  });
  /* R3 replaced the sample flag with the three-state review model; the old
   * assertion "every entry is sample" is now "every entry has a status, and
   * only approved entries are served". */
  it("reviewStatus counts the three states", () => {
    const r = sampleReview();
    expect(r.entries).toBeGreaterThanOrEqual(20);
    expect(r.draft + r.reviewed + r.approved).toBe(r.entries);
    expect(r.files.length).toBe(8);
  });
  it("every entry carries a valid R3 status", () => {
    const { all } = getKnowledge();
    expect(all.every((e) => ["draft", "reviewed", "approved"].includes(e.status))).toBe(true);
  });
});

describe("fix 2: negation -> excluded_topics", () => {
  it("detects the real-log negation phrasings", () => {
    const cases: Array<[string, string | null]> = [
      ["no booking", "booking"],
      ["i don't want booking", "booking"],
      ["i don't wanna book", "booking"],
      ["no i don't want booking", "booking"],
      ["not pricing", "pricing"],
      ["don't need languages", "languages"],
      ["how to book", null],
      ["what languages do you support", null],
    ];
    for (const [msg, topic] of cases) {
      const n = detectNegation(msg);
      expect(n?.topic.id ?? null, msg).toBe(topic);
    }
  });
  it("reply = short ack + ask what they want instead; excludes for 4 turns", async () => {
    const c = convo();
    const r = await c("no booking");
    expect(r.debug.intent).toBe("negation");
    expect(r.text).toMatch(/aside for now/);
    expect(r.text).toMatch(/instead\?/);
    expect(r.state.excluded).toHaveLength(1);
    expect(r.state.excluded[0]).toEqual({
      topic: "booking",
      untilTurn: r.state.turn + 4,
    });
  });
  it("while excluded: knowledge replies never mention booking", async () => {
    const c = convo();
    await c("no booking");
    const r = await c("what languages do you support");
    expect(r.text).toMatch(/Source: Supported Languages/);
    expect(r.text.toLowerCase()).not.toMatch(/\bbook/);
  });
  it("asking for the topic again lifts the exclusion", async () => {
    const c = convo();
    await c("no booking");
    const r = await c("how to book");
    expect(r.state.excluded).toHaveLength(0);
    expect(r.text).toMatch(/Source: How to Book/);
  });
  it("generalizes to other topics (pricing, languages)", () => {
    const t = TOPICS.find((x) => x.id === "pricing")!;
    expect(stripMentions("Rates start at zero. Hello world.", [t])).toBe(
      "Hello world.",
    );
    expect(stripMentions("Rates only.", [t])).toBeNull();
  });
});

describe("fix 3: complaint vs small talk", () => {
  it("maps every real-log complaint message to complaint", () => {
    const msgs = [
      "bro what",
      "bro be serious",
      "answer me bro",
      "r u kidding me",
      "what the heck r u doing",
      "omg",
      "mf",
      "wtf",
    ];
    for (const m of msgs) {
      expect(classify(m).intent, m).toBe("complaint");
    }
  });
  it("greeting/smalltalk only without complaint cues", () => {
    expect(classify("hi").intent).toBe("greeting");
    expect(classify("hey what's up").intent).not.toBe("complaint");
    expect(classify("you are stupid").intent).toBe("insult_frustration");
  });
  it("reply = one ownership sentence + one concrete fix question", async () => {
    const c = convo();
    const r = await c("bro what");
    expect(r.debug.intent).toBe("complaint");
    expect(r.text).toMatch(/(on me|dropped the ball|call that out|lost the thread)/i);
    expect(r.text).toMatch(/\?/);
  });
});

describe("fix 4: repeat detection", () => {
  it("2nd time -> numbered steps (max 5) + Which step is unclear?", async () => {
    const c = convo();
    await c("how to book");
    const r = await c("how to book");
    expect(r.text).toMatch(/^1\./m);
    expect(r.text).toMatch(/Which step is unclear\?/);
    const numbered = r.text.split("\n").filter((l) => /^\d+\./.test(l));
    expect(numbered.length).toBeLessThanOrEqual(5);
  });
  it("3rd time -> offer to start the flow or hand off", async () => {
    const c = convo();
    await c("how to book");
    await c("how to book");
    const r = await c("how to book");
    expect(r.text).toMatch(/Talk to a human/);
    expect(r.text).toMatch(/ticket/i);
  });
});

describe("fix 5: continuation words", () => {
  it("recognizes continuation words", () => {
    for (const w of ["next", "more", "continue", "go on", "and?", "then?"]) {
      expect(isContinuationWord(w), w).toBe(true);
    }
    expect(isContinuationWord("hello")).toBe(false);
  });
  it("continues the multi-part answer, then offers options", async () => {
    const c = convo();
    await c("how to book");
    const s1 = await c("next");
    expect(s1.debug.intent).toBe("continuation");
    expect(s1.text).toMatch(/Source: How to Book/);
    expect(s1.text).toMatch(/phone/i); // section 2, not section 1 again
    const s2 = await c("more");
    expect(s2.text).toMatch(/language pair/); // section 3
    const s3 = await c("then?");
    /* R9: the exhausted continuation shows the registry menu — a sentence plus
     * 4-6 topics that have content, not two options typed into the sentence. */
    expect(s3.text).toMatch(/last of it/i);
    expect(s3.text).not.toMatch(/interpreting profession/);
    expect(s3.quickReplies?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(s3.quickReplies?.at(-1)).toBe("Something else");
  });
  it("with nothing to continue -> the registry menu, not two options", async () => {
    const c = convo();
    const r = await c("next");
    expect(r.debug.intent).toBe("continuation");
    expect(r.text).toMatch(/what I cover/i);
    expect(r.text).not.toMatch(/ or .*\?/);
    expect(r.quickReplies?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(r.quickReplies).toContain("Something else");
  });
});

describe("fix 6: offer-following", () => {
  it("capabilities reply offers the registry groups as buttons", async () => {
    const c = convo();
    const r = await c("what can you do");
    expect(r.debug.intent).toBe("capabilities");
    /* R9: the menus come from data/topics.yaml. offers.yaml still exists for
     * the "the interpreting profession" label, but it no longer drives the
     * capability reply — the groups do. */
    expect(r.quickReplies).toContain("Modes");
    expect(r.quickReplies).toContain("VoxRelay");
    expect(r.quickReplies?.at(-1)).toBe("Something else");
    expect(r.text).toMatch(/book/i);
    expect(loadOffers()).toHaveLength(3);
    expect(
      matchOffer("the interpreting profession", loadOffers())?.query,
    ).toBe("the interpreting profession");
  });
  it("returns the profession overview, not the hospital session entry", async () => {
    const c = convo();
    await c("what can you do");
    const r = await c("the interpreting profession");
    expect(r.text).toMatch(/Source: Services/);
    expect(r.text).toMatch(/profession built on accuracy/);
    expect(r.text).not.toMatch(/intake|discharge|hospital communication/i);
  });
});

describe("fix 7: can't find it -> help_locate", () => {
  it("classifies the real-log phrasings", () => {
    for (const m of ["i can't find it", "where is it", "no and i can't find it and how"]) {
      expect(classify(m).intent, m).toBe("help_locate");
    }
  });
  it("reply uses repo UI paths and a short way to a human", async () => {
    const c = convo();
    const r = await c("i can't find it");
    expect(r.debug.intent).toBe("help_locate");
    expect(r.text).toMatch(/chat|home page/);
    expect(r.text).toMatch(/Talk to a human/);
    const paths = loadUiPaths();
    expect(paths.some((p) => p.where.includes("[TODO: confirm UI path]"))).toBe(true);
  });
});

describe("fix 8: meta_style", () => {
  it("ack <= 5 words, sets style, re-answers immediately", async () => {
    const c = convo();
    await c("what is interpretation");
    const r = await c("reply in a better way, natural");
    expect(r.debug.intent).toBe("meta_style");
    const ack = r.text.split("\n")[0]!;
    const words = ack.split(/[\s—–]+/).filter(Boolean);
    expect(words.length).toBeLessThanOrEqual(5);
    expect(r.state.style).toBe("simple");
    const rest = r.text.split("\n\n").slice(1).join("\n\n");
    expect(rest).toMatch(/interpret/i);
    expect(rest.length).toBeGreaterThan(30);
  });
  it("shorter -> concise, step by step -> steps", async () => {
    const c = convo();
    await c("what is interpretation");
    const a = await c("shorter");
    expect(a.state.style).toBe("concise");
    const b = await c("step by step");
    expect(b.state.style).toBe("steps");
    expect(b.text).toMatch(/^\d+\./m);
  });
  it("pickStyle maps the real-log phrasings", () => {
    expect(pickStyle("shorter")).toBe("concise");
    expect(pickStyle("step by step")).toBe("steps");
    expect(pickStyle("simpler")).toBe("simple");
    expect(pickStyle("like claude")).toBe("simple");
    expect(pickStyle("reply in a better way, natural")).toBe("simple");
  });
});

describe("fix 9: terminology routing", () => {
  it("never answers terminology with the booking how-to", async () => {
    const c = convo();
    const r = await c("i need terminology");
    expect(r.debug.intent).toBe("terminology_request");
    expect(r.text).not.toMatch(/booking form|on-site, phone, or video/);
    expect(r.text).toMatch(/Source: Glossary|Which term or topic/);
  });
});

describe("fix 10: booking intent still starts the flow", () => {
  it('"I wanna book" and "book" start the booking flow', async () => {
    const a = convo();
    const r1 = await a("I wanna book");
    expect(r1.debug.intent).toBe("booking_request");
    expect(r1.state.flow).toBe("booking");
    const b = convo();
    const r2 = await b("book");
    expect(r2.debug.intent).toBe("booking_request");
    expect(r2.state.flow).toBe("booking");
  });
});

describe("fix 11: tone matching", () => {
  it("lowercase casual acks never use formal lines", async () => {
    const c = convo();
    const ok = await c("ok");
    expect(ok.debug.intent).toBe("affirmative");
    expect(ok.text).not.toMatch(/^(Understood\.|Very well\.|Thank you for)/);
    expect(ok.debug.tone).toBe("casual");
    const thx = await c("thanks");
    expect(thx.text).not.toMatch(/^(Thank you for)/);
    expect(thx.debug.tone).toBe("casual");
  });
  it("formal input stays formal", () => {
    expect(detectTone("Hello, how are you today")).toBe("formal");
  });
});

describe("fix 12: good night -> casual goodnight", () => {
  it("never the formal Goodbye — take care line", async () => {
    const c = convo();
    const r = await c("good night");
    expect(r.debug.intent).toBe("goodbye_goodnight");
    expect(r.text).toMatch(/night/i);
    expect(r.text).not.toContain("Goodbye — take care");
    expect(r.debug.tone).toBe("casual");
  });
});

describe("toSteps helper", () => {
  it("numbers at most 5 lines and asks which step is unclear", () => {
    const text = "One. Two. Three. Four. Five. Six.\n\nSource: X";
    const out = toSteps(text);
    expect(out.split("\n").filter((l) => /^\d+\./.test(l)).length).toBe(5);
    expect(out).toContain("Which step is unclear?");
    expect(out).toContain("Source: X");
  });
});
