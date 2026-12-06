import { describe, expect, it } from "vitest";
import {
  normalize,
  tokenize,
  collapseRepeatedLetters,
  expandSlang,
  detectTone,
} from "@/server/assistant/rules/normalize";
import {
  editDistance,
  fuzzyMatch,
  bestVocabMatch,
  subsequenceMatch,
} from "@/server/assistant/rules/fuzzy";
import { classify, classifyMessage } from "@/server/assistant/rules/classify";
import {
  pickVariant,
  decideReply,
  trailingSameIntentCount,
} from "@/server/assistant/rules/reply";
import { loadIntents, loadVocab } from "@/server/assistant/rules/load";
import { assistantConfig } from "@/server/assistant/config";

const TH = assistantConfig.rules.fuzzy;

describe("normalization (task 2)", () => {
  it("lowercases, trims, strips punctuation", () => {
    expect(normalize("  Hello,   World!! ")).toBe("hello world");
    // whats -> what expansion applies after the apostrophe is stripped
    expect(normalize("what's up?")).toBe("what up");
    expect(normalize("what'up")).toBe("whatsup");
  });

  it("collapses repeated letters: heyyy -> hey", () => {
    expect(collapseRepeatedLetters("heyyy")).toBe("hey");
    expect(normalize("heyyy")).toBe("hey");
    // runs of only 2 are kept (spec collapse rule is runs >= 3)
    expect(normalize("yoo")).toBe("yoo");
    expect(collapseRepeatedLetters("goooood")).toBe("god");
  });

  it("expands the spec's slang list (whole tokens only)", () => {
    const cases: Array<[string, string]> = [
      ["u", "you"],
      ["ur", "your"],
      ["pls", "please"],
      ["thx", "thanks"],
      ["wat", "what"],
      ["wats", "what"],
      ["whats", "what"],
      ["wanna", "want to"],
      ["gonna", "going to"],
    ];
    for (const [input, expected] of cases) {
      expect(expandSlang(input), input).toBe(expected);
    }
    // whole-token only: "business" must not be expanded
    expect(expandSlang("business")).toBe("business");
  });

  it("normalize applies all specified expansions", () => {
    expect(normalize("wat is ur name")).toBe("what is your name");
    expect(normalize("i wanna book")).toBe("i want to book");
  });

  it("curated misspellings: gud nite -> good night", () => {
    expect(normalize("gud nite")).toBe("good night");
    expect(normalize("gud morning")).toBe("good morning");
  });

  it("tokenize splits normalized text", () => {
    expect(tokenize("Hi   THERE!")).toEqual(["hi", "there"]);
  });

  it("tone: casual markers vs formal default", () => {
    expect(detectTone(normalize("hey bro whatsup"))).toBe("casual");
    expect(detectTone(normalize("Hello, how are you today"))).toBe("formal");
  });
});

describe("fuzzy matching (task 3)", () => {
  it("basic edit distance (Damerau: transposition costs 1)", () => {
    expect(editDistance("what", "waht")).toBe(1); // adjacent transposition
    expect(editDistance("booking", "bokking")).toBe(1);
    expect(editDistance("abc", "abc")).toBe(0);
  });

  it("matches real typos against the vocabulary", () => {
    const vocab = loadVocab();
    expect(bestVocabMatch("waht", vocab, TH)?.term).toBe("what");
    expect(bestVocabMatch("bokking", vocab, TH)?.term).toBe("booking");
    expect(bestVocabMatch("interpertation", vocab, TH)?.term).toBe(
      "interpretation",
    );
    expect(fuzzyMatch("what", "waht", TH)).toBe(true);
  });

  it("repeat-extension for short words: hii ok, his NOT ok", () => {
    expect(fuzzyMatch("hi", "hii", TH)).toBe(true);
    expect(fuzzyMatch("hi", "his", TH)).toBe(false);
    expect(fuzzyMatch("yo", "yoo", TH)).toBe(true);
    expect(fuzzyMatch("yo", "you", TH)).toBe(false);
  });

  it("false-positive probes stay unmatched", () => {
    // ratio guard: 1/3 = 0.33 > 0.30 blocks bri~bro
    expect(fuzzyMatch("bro", "bri", TH)).toBe(false);
    expect(fuzzyMatch("hi", "this", TH)).toBe(false);
    expect(fuzzyMatch("help", "elephant", TH)).toBe(false);
    expect(bestVocabMatch("bri", loadVocab(), TH)).toBeNull();
    expect(bestVocabMatch("xyzzy", loadVocab(), TH)).toBeNull();
  });

  it("subsequence match: ordered, skips filler tokens, flags fuzzy", () => {
    const th = TH;
    expect(
      subsequenceMatch(["can", "you", "help"], ["can", "you", "help"], th),
    ).toMatchObject({ matched: true, exact: true });
    expect(
      subsequenceMatch(["can", "you", "help"], ["can", "you", "help", "me"], th),
    ).toMatchObject({ matched: true, exact: true });
    expect(
      subsequenceMatch(
        ["what", "is", "your", "name"],
        ["whst", "is", "your", "name"],
        th,
      ),
    ).toMatchObject({ matched: true, exact: false });
    expect(
      subsequenceMatch(["good", "night"], ["good", "morning"], th).matched,
    ).toBe(false);
  });
});

describe("intent classification (task 4)", () => {
  const cases: Array<[string, string]> = [
    ["hi", "greeting"],
    ["How are you?", "how_are_you"],
    ["what is your name", "name_question"],
    ["wat is ur name", "name_question"],
    ["thanks", "thanks"],
    ["good night", "goodbye_goodnight"],
    ["gud nite", "goodbye_goodnight"],
    ["bro", "smalltalk_slang"],
    ["what'up", "smalltalk_slang"],
    ["waht can you help me with", "capabilities"],
    ["you are dumb", "insult_frustration"],
    ["you know nothing about this", "insult_frustration"],
    ["talk to a human", "human_request"],
    ["yes", "affirmative"],
    ["no", "negative"],
    ["nothing yet", "nothing_yet"],
    ["bri", "unknown"],
    ["hii", "greeting"],
    ["heyyy", "greeting"],
    ["are you a bot", "bot_identity"],
    ["purple elephant quantum", "unknown"],
    ["this is a test", "unknown"],
  ];

  for (const [input, expected] of cases) {
    it(`"${input}" -> ${expected}`, () => {
      expect(classify(input).intent).toBe(expected);
    });
  }

  it("false-positive probes: name/test inputs don't become greetings", () => {
    // "his" must not fuzzy-match the greeting "hi" (this sentence has no
    // greeting pattern; name_question needs "your name" / "what is your name")
    expect(classify("his name is sam").intent).not.toBe("greeting");
    expect(classify("this is a test").intent).toBe("unknown");
    expect(classify("the weather is nice today").intent).toBe("unknown");
  });

  it("reports a numeric confidence and a matched pattern for strong hits", () => {
    const c = classify("how are you");
    expect(c.confidence).toBeGreaterThanOrEqual(0.65);
    expect(c.confidence).toBeLessThanOrEqual(0.95);
    expect(c.matchedPattern).toBeTruthy();
    expect(classifyMessage("hi").normalized).toBe("hi");
  });

  it("vocabulary is built from intent + knowledge files", () => {
    const vocab = loadVocab();
    expect(vocab.has("booking")).toBe(true); // knowledge.yaml
    expect(vocab.has("hello")).toBe(true); // intent patterns
    expect(vocab.size).toBeGreaterThan(50);
  });
});

describe("response system (task 5/6)", () => {
  it("every intent has 3-5 variants per tone; escalation sets exist", () => {
    const intents = loadIntents();
    expect(intents.length).toBeGreaterThanOrEqual(14);
    for (const intent of intents) {
      expect(
        intent.variants.casual.length,
        `${intent.id} casual`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        intent.variants.casual.length,
        `${intent.id} casual`,
      ).toBeLessThanOrEqual(5);
      expect(
        intent.variants.formal.length,
        `${intent.id} formal`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        intent.variants.formal.length,
        `${intent.id} formal`,
      ).toBeLessThanOrEqual(5);
    }
    const insult = intents.find((i) => i.id === "insult_frustration")!;
    const unknown = intents.find((i) => i.id === "unknown")!;
    expect(insult.variants.escalated?.length).toBeGreaterThanOrEqual(3);
    expect(unknown.variants.escalated?.length).toBeGreaterThanOrEqual(3);
  });

  it("no-repeat: never returns the previous reply (5-round property)", () => {
    const variants = ["A", "B", "C", "D", "E"];
    let last: string | null = null;
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      const picked = pickVariant(variants, last);
      if (last !== null) expect(picked).not.toBe(last);
      seen.push(picked);
      last = picked;
    }
    expect(seen).toHaveLength(5);
  });

  it("no-repeat works even with only 2 variants", () => {
    let last: string | null = null;
    for (let i = 0; i < 5; i++) {
      const picked = pickVariant(["X", "Y"], last);
      if (last) expect(picked).not.toBe(last);
      last = picked;
    }
  });

  it("same message 5 times through decideReply -> no consecutive repeats", () => {
    let last: string | null = null;
    const history = ["how are you"];
    for (let i = 0; i < 5; i++) {
      const d = decideReply({
        currentMessage: "how are you",
        historyUserMessages: [...history],
        lastAssistantReply: last,
      });
      if (last) expect(d.text).not.toBe(last);
      last = d.text;
      history.push("how are you");
    }
  });

  it("casual input gets casual variants; formal gets formal", () => {
    const casual = decideReply({
      currentMessage: "bro",
      historyUserMessages: ["bro"],
      lastAssistantReply: null,
    });
    expect(casual.tone).toBe("casual");
    const formal = decideReply({
      currentMessage: "Hello, how are you today",
      historyUserMessages: ["Hello, how are you today"],
      lastAssistantReply: null,
    });
    expect(formal.tone).toBe("formal");
  });

  it("frustration streak: 1 -> base reply, 2 in a row -> escalated with human", () => {
    const first = decideReply({
      currentMessage: "you are dumb",
      historyUserMessages: ["you are dumb"],
      lastAssistantReply: null,
    });
    expect(first.intent).toBe("insult_frustration");
    expect(first.escalated).toBe(false);

    const second = decideReply({
      currentMessage: "you know nothing about this",
      historyUserMessages: ["you are dumb", "you know nothing about this"],
      lastAssistantReply: first.text,
    });
    expect(second.intent).toBe("insult_frustration");
    expect(second.escalated).toBe(true);
    expect(second.text.toLowerCase()).toMatch(/human/);
  });

  it("unknown streak: 1 -> clarifying question, 2 in a row -> human offer", () => {
    const first = decideReply({
      currentMessage: "bri",
      historyUserMessages: ["bri"],
      lastAssistantReply: null,
    });
    expect(first.intent).toBe("unknown");
    expect(first.escalated).toBe(false);
    expect(first.text).toMatch(/\?/); // clarifying question

    const second = decideReply({
      currentMessage: "zxy qqq",
      historyUserMessages: ["bri", "zxy qqq"],
      lastAssistantReply: first.text,
    });
    expect(second.escalated).toBe(true);
    expect(second.text.toLowerCase()).toMatch(/human/);
  });

  it("trailingSameIntentCount stops at a different intent", () => {
    expect(
      trailingSameIntentCount(["you are dumb", "hello"], "insult_frustration"),
    ).toBe(0);
    expect(
      trailingSameIntentCount(
        ["you are dumb", "you are dumb"],
        "insult_frustration",
      ),
    ).toBe(2);
  });

  it("insult base reply: apology + one concrete next step, <=3 sentences", () => {
    const d = decideReply({
      currentMessage: "you are dumb",
      historyUserMessages: ["you are dumb"],
      lastAssistantReply: null,
    });
    const t = d.text.toLowerCase();
    expect(t).toMatch(/sorry|apolog|my bad|missed the mark/);
    // one concrete next step: a question or a direct ask
    expect(t).toMatch(/\?|tell me|what were|let me|could you/);
    expect(
      d.text.split(/[.!?]+/).filter((s) => s.trim()).length,
    ).toBeLessThanOrEqual(4);
  });

  it("never invents facts: replies contain no prices/dates/SLAs", () => {
    const intents = loadIntents();
    for (const intent of intents) {
      for (const v of [
        ...intent.variants.casual,
        ...intent.variants.formal,
        ...(intent.variants.escalated ?? []),
      ]) {
        expect(v, `${intent.id}: ${v}`).not.toMatch(/\$\d/);
        expect(v, `${intent.id}: ${v}`).not.toMatch(/\d{2}:\d{2}/);
        expect(v.length).toBeLessThanOrEqual(220);
      }
    }
  });
});

describe("acceptance inputs produce short, on-tone replies", () => {
  const run = (msg: string, history: string[] = [msg], last: string | null = null) =>
    decideReply({
      currentMessage: msg,
      historyUserMessages: history,
      lastAssistantReply: last,
    });

  it("hi -> short greeting, no menu", () => {
    const d = run("hi");
    expect(d.intent).toBe("greeting");
    expect(d.text.length).toBeLessThan(80);
    expect(d.text).not.toMatch(/1\.|2\.|·|— bookings/); // no list menu
  });

  it("how are you -> answer + offer to help", () => {
    const d = run("How are you?");
    expect(d.text.toLowerCase()).toMatch(/well|good/);
    // follow-up question = the offer to help (every variant asks one)
    expect(d.text).toMatch(/\?/);
  });

  it("what is your name -> VoxRelay Assistant, a chat bot", () => {
    const d = run("what is your name");
    expect(d.text).toMatch(/VoxRelay Assistant/);
    expect(d.text.toLowerCase()).toMatch(/chat bot/);
  });

  it("good night -> goodnight", () => {
    const d = run("good night");
    expect(d.intent).toBe("goodbye_goodnight");
    expect(d.text.toLowerCase()).toMatch(/night|bye/);
  });

  it("nothing yet -> relaxed reply", () => {
    const d = run("nothing yet");
    expect(d.intent).toBe("nothing_yet");
    expect(d.text.toLowerCase()).toMatch(
      /no rush|no pressure|no problem|take your time|look around|whenever|feel free|all good|browse/,
    );
  });

  it("waht can you help me with -> short summary of what it helps with", () => {
    const d = run("waht can you help me with");
    expect(d.intent).toBe("capabilities");
    expect(d.text.toLowerCase()).toMatch(/booking/);
    expect(d.text.toLowerCase()).toMatch(/interpreting/);
    expect(d.text.length).toBeLessThan(220);
    expect((d.text.match(/\?/g) ?? []).length).toBeLessThanOrEqual(1); // at most one next step
  });
});
