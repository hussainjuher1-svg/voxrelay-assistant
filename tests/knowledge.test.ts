import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  retrieve,
  tierForConfidence,
} from "@/server/assistant/knowledge/retriever";
import {
  buildKnowledgeReply,
  knowledgeReply,
  isQuestionLike,
} from "@/server/assistant/knowledge/answer";
import {
  getKnowledge,
  parseKnowledgeFile,
} from "@/server/assistant/knowledge/loader";
import {
  stem,
  tokenizeQuery,
  canonicalize,
} from "@/server/assistant/knowledge/tokenize";
import { RulesProvider } from "@/server/assistant/providers/llm/rules";

const KNOWLEDGE_DIR = path.join(process.cwd(), "knowledge");
const REQUIRED_FILES = [
  "about.md",
  "services.md",
  "how-to-book.md",
  "languages.md",
  "pricing-and-payment.md",
  "support-and-contact.md",
  "faq.md",
  "glossary.md",
];

async function providerReply(
  message: string,
): Promise<{ text: string; debug: ReturnType<RulesProvider["getDebugInfo"]> }> {
  const provider = new RulesProvider();
  let text = "";
  for await (const chunk of provider.stream({
    messages: [{ role: "user", content: message }],
    temperature: 0,
  })) {
    text += chunk;
  }
  return { text, debug: provider.getDebugInfo() };
}

describe("knowledge base files (tasks 1/2)", () => {
  it("has exactly the 8 required topic files", () => {
    const md = readdirSync(KNOWLEDGE_DIR)
      .filter((f) => f.endsWith(".md"))
      .sort();
    expect(md).toEqual([...REQUIRED_FILES].sort());
  });

  it("every file has required front matter", () => {
    for (const file of REQUIRED_FILES) {
      const parsed = parseKnowledgeFile(path.join(KNOWLEDGE_DIR, file));
      expect(parsed.front.id, file).toBeTruthy();
      expect(parsed.front.title, file).toBeTruthy();
      expect(parsed.front.id, file).toBe(file.replace(/\.md$/, ""));
      expect(Array.isArray(parsed.front.tags), file).toBe(true);
      expect(parsed.front.tags!.length, file).toBeGreaterThan(0);
      expect(Array.isArray(parsed.front.keywords), file).toBe(true);
      expect(parsed.front.keywords!.length, file).toBeGreaterThan(0);
      expect(parsed.front.last_reviewed, file).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("every entry is a bounded answer with keywords + sample questions", () => {
    const data = getKnowledge();
    expect(data.entries.length).toBeGreaterThanOrEqual(20);
    for (const entry of data.entries) {
      const sentences = entry.answer
        .split(/[.!?]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      expect(sentences.length, `${entry.id} sentences`).toBeGreaterThanOrEqual(1);
      /* A conversational answer is 1-4 sentences. An entry that a reader is
       * meant to follow (steps, stages) is longer by design — Phase 2/3 lifted
       * the flat cap so an entry can keep its own numbered layout instead of
       * being squeezed into one paragraph. The bound that matters is that the
       * answer is still a bounded, reviewable block, not a document. */
      const bound = entry.structured.includes("\n") ? 12 : 4;
      expect(sentences.length, `${entry.id} sentences`).toBeLessThanOrEqual(bound);
      expect(entry.keywords.length, `${entry.id} keywords`).toBeGreaterThanOrEqual(3);
      expect(entry.sampleQuestions.length, `${entry.id} questions`).toBeGreaterThanOrEqual(2);
      /* the paragraph form stays short; the structured form may be longer,
       * because that is the whole point of it */
      expect(entry.answer.length, `${entry.id} length`).toBeLessThan(700);
    }
  });

  it("lists every [TODO: confirm with owner] in knowledge/", () => {
    const todos: string[] = [];
    for (const file of REQUIRED_FILES) {
      const raw = readFileSync(path.join(KNOWLEDGE_DIR, file), "utf8");
      const matches = raw.match(/\[TODO: confirm with owner\]/g) ?? [];
      if (matches.length > 0) todos.push(`${file} x${matches.length}`);
    }
    // known unconfirmed items (update this list when TODOs are added/resolved)
    // Phase 3E: faq.md gained the "who runs VoxRelay" entry, which is also a
    // [TODO: confirm with owner]
    expect(todos.sort()).toEqual(["faq.md x2", "pricing-and-payment.md x1"]);
  });
});

describe("tokenization, stemming, synonyms (task 3)", () => {
  it("light stemming: plurals and -ing", () => {
    expect(stem("bookings")).toBe("book");
    expect(stem("interpreting")).toBe("interpret");
    expect(stem("languages")).toBe("language");
    expect(stem("fees")).toBe("fee");
    expect(stem("class")).toBe("class"); // -ss preserved
  });

  it("synonym map canonicalizes the owner-specified groups", () => {
    // (map keys are stored post-stemming, so assert via canonicalize)
    expect(canonicalize(["booking"])[0]).toBe("book");
    expect(canonicalize(["reserve"])[0]).toBe("book");
    expect(canonicalize(["appointment"])[0]).toBe("book");
    expect(canonicalize(["interpretation"])[0]).toBe("interpreter");
    expect(canonicalize(["interpreting"])[0]).toBe("interpreter");
    expect(canonicalize(["translator"])[0]).toBe("interpreter");
    expect(canonicalize(["cost"])[0]).toBe("price");
    expect(canonicalize(["fee"])[0]).toBe("price");
    expect(canonicalize(["rate"])[0]).toBe("price");
  });

  it("query tokens drop stopwords and resolve typos via the vocab", () => {
    const data = getKnowledge();
    expect(tokenizeQuery("what is the", data.rawVocab)).toEqual([]);
    expect(tokenizeQuery("interpertation", data.rawVocab)[0]?.canonical).toBe(
      "interpreter",
    );
    // first-letter guard: tour must not resolve to hour
    expect(tokenizeQuery("tour", data.rawVocab)).toEqual([]);
  });
});

describe("ranking (task 3)", () => {
  const cases: Array<[string, string]> = [
    ["what is interpretation", "services#what-interpretation-is"],
    ["how to book", "how-to-book#booking-an-interpreter-in-five-steps"],
    ["bookings", "how-to-book#booking-an-interpreter-in-five-steps"],
    ["what languages do you support", "languages#confirmed-languages"],
    ["how much does it cost", "pricing-and-payment#current-rates"],
    ["how do I cancel", "faq#cancelling-and-rescheduling"],
    ["what does consent mean", "glossary#core-visit-terms"],
    ["how do I contact support", "support-and-contact#how-to-get-support"],
  ];
  for (const [query, entryId] of cases) {
    it(`"${query}" -> ${entryId}`, () => {
      const hit = retrieve(query);
      expect(hit.top?.entryId).toBe(entryId);
      expect(hit.tier).toBe("high");
    });
  }

  it("returns up to 3 alternatives below the top result", () => {
    const hit = retrieve("how to book");
    expect(hit.alternatives.length).toBeGreaterThanOrEqual(1);
    expect(hit.alternatives.length).toBeLessThanOrEqual(3);
    expect(hit.alternatives.every((a) => a.entryId !== hit.top!.entryId)).toBe(true);
    expect(hit.score).toBeGreaterThanOrEqual(hit.alternatives[0]!.score);
  });

  it("previous turn context favors the phone-booking entry", () => {
    const alone = retrieve("how to book");
    expect(alone.top?.entryId).toBe(
      "how-to-book#booking-an-interpreter-in-five-steps",
    );
    const withContext = retrieve("how to book", "phone interpreting");
    expect(withContext.top?.entryId).toBe("how-to-book#booking-by-phone");
  });
});

describe("thresholds (task 3)", () => {
  it("tier cutoffs on normalized confidence", () => {
    expect(tierForConfidence(0.9)).toBe("high");
    expect(tierForConfidence(0.5)).toBe("high");
    expect(tierForConfidence(0.49)).toBe("medium");
    expect(tierForConfidence(0.25)).toBe("medium");
    expect(tierForConfidence(0.249)).toBe("low");
    expect(tierForConfidence(0)).toBe("low");
  });

  const fakeTop = {
    entryId: "x#y",
    fileId: "x",
    fileTitle: "Test Topic",
    title: "An entry",
    answer: "The answer text.",
  };

  it("high -> answer + Source only", () => {
    const built = buildKnowledgeReply(
      { tier: "high", score: 0.9, rawScore: 9, overlap: 1,
      matchedTerms: 1,
      contentTerms: 1, top: fakeTop, alternatives: [] },
      "q",
    );
    expect(built?.text).toBe("The answer text.\n\nSource: Test Topic");
  });

  it("medium -> answer + Source + Is that what you meant?", () => {
    const built = buildKnowledgeReply(
      { tier: "medium", score: 0.35, rawScore: 1.4, overlap: 1,
      matchedTerms: 1,
      contentTerms: 1, top: fakeTop, alternatives: [] },
      "q",
    );
    expect(built?.text).toContain("The answer text.");
    expect(built?.text).toContain("Source: Test Topic");
    expect(built?.text).toContain("Is that what you meant?");
  });

  it("low + question-like -> no info + human, no Source", () => {
    const built = buildKnowledgeReply(
      { tier: "low", score: 0.05, rawScore: 0.1, overlap: 0,
      matchedTerms: 0,
      contentTerms: 0, top: null, alternatives: [] },
      "do you offer helicopter tours",
    );
    expect(built?.text).toMatch(/I don't have that information/i);
    expect(built?.text).toMatch(/human/i);
    expect(built?.text).not.toContain("Source:");
  });

  it("low + not question-like -> null (intent reply takes over)", () => {
    expect(
      buildKnowledgeReply(
        { tier: "low", score: 0, rawScore: 0, overlap: 0,
      matchedTerms: 0,
      contentTerms: 0, top: null, alternatives: [] },
        "bri",
      ),
    ).toBeNull();
    expect(knowledgeReply("bri")).toBeNull();
  });

  it("real garbage query lands low with no top entry", () => {
    const hit = retrieve("do you offer helicopter tours");
    expect(hit.tier).toBe("low");
    expect(hit.top).toBeNull();
    expect(hit.score).toBe(0);
  });

  it("real canonical query lands high", () => {
    expect(retrieve("what is interpretation").tier).toBe("high");
  });

  it("question-like detection", () => {
    expect(isQuestionLike("what is interpretation")).toBe(true);
    expect(isQuestionLike("how to book")).toBe(true);
    expect(isQuestionLike("do you offer x?")).toBe(true);
    expect(isQuestionLike("bri")).toBe(false);
    expect(isQuestionLike("bookings")).toBe(false);
  });
});

describe("typo handling (task 3)", () => {
  it('"wat is interpertation" finds the interpretation entry', () => {
    const hit = retrieve("wat is interpertation");
    expect(hit.top?.entryId).toBe("services#what-interpretation-is");
    expect(hit.tier).toBe("high");
  });

  it('"bokking an interpreter" finds the booking entry', () => {
    const hit = retrieve("bokking an interpreter");
    expect(hit.top?.fileId).toBe("how-to-book");
  });

  it('"bri" stays low (no false fuzzy hit into the KB)', () => {
    expect(retrieve("bri").tier).toBe("low");
  });
});

describe("answer building + routing (tasks 4/6)", () => {
  it("greetings never trigger retrieval (provider level)", async () => {
    const { text, debug } = await providerReply("hi");
    expect(text).not.toContain("Source:");
    expect(debug?.retrieval).toBeUndefined();
    expect(debug?.intent).toBe("greeting");
  });

  it("small talk never triggers retrieval", async () => {
    const { text, debug } = await providerReply("bro");
    expect(text).not.toContain("Source:");
    expect(debug?.retrieval).toBeUndefined();
  });

  it("question-like unknown input routes to retrieval with Source", async () => {
    const { text, debug } = await providerReply("what is interpretation");
    expect(text).toContain("Source: Services");
    expect(debug?.retrieval?.tier).toBe("high");
    expect(debug?.retrieval?.entryId).toBe("services#what-interpretation-is");
  });

  it("low + question-like gives no-info + human through the provider", async () => {
    const { text, debug } = await providerReply("do you offer helicopter tours");
    expect(text).toMatch(/I don't have that information/i);
    expect(text).toMatch(/human/i);
    expect(text).not.toContain("Source:");
    expect(debug?.retrieval?.tier).toBe("low");
  });
});

describe("acceptance (Phase 2 list)", () => {
  it("1. what is interpretation -> definition + source", () => {
    const reply = knowledgeReply("what is interpretation")!;
    expect(reply.text).toMatch(/language into another/);
    expect(reply.text).toContain("Source: Services");
  });

  it("2. how to book -> booking steps + source", () => {
    const reply = knowledgeReply("how to book")!;
    expect(reply.text).toMatch(/booking form/);
    expect(reply.text).toMatch(/language pair/);
    expect(reply.text).toContain("Source: How to Book");
  });

  it("3. bookings -> short helpful answer, not a menu", () => {
    const reply = knowledgeReply("bookings")!;
    expect(reply.text).toMatch(/booking form/);
    expect(reply.text).toContain("Source: How to Book");
    expect(reply.text).not.toMatch(/^\s*\d+\.\s/m); // no numbered menu
    expect(reply.text.length).toBeLessThan(600);
  });

  it("4. what languages do you support -> from file", () => {
    const reply = knowledgeReply("what languages do you support")!;
    expect(reply.text).toMatch(/Bengali/);
    expect(reply.text).toMatch(/Arabic/);
    expect(reply.text).toContain("Source: Supported Languages");
  });

  it("5. how much does it cost -> pricing from file (honest, no placeholder)", () => {
    const reply = knowledgeReply("how much does it cost")!;
    expect(reply.text).toMatch(/15-minute/);
    expect(reply.text).toContain("Source: Pricing and Payment");
    // Phase 3E (F.4): [TODO …] markers are editorial notes, never user-visible
    expect(reply.text).not.toMatch(/\[TODO/i);
    expect(reply.text).toMatch(/not confirmed/i);
    expect(reply.text).toMatch(/human/i);
  });

  it("6. do you offer helicopter tours -> no info + human option", () => {
    const reply = knowledgeReply("do you offer helicopter tours")!;
    expect(reply.text).toMatch(/I don't have that information/i);
    expect(reply.text).toMatch(/Talk to a human/);
    expect(reply.text).not.toContain("Source:");
  });

  it("7. hi -> no retrieval, no source line (provider)", async () => {
    const { text } = await providerReply("hi");
    expect(text).not.toContain("Source:");
    expect(text.toLowerCase()).not.toMatch(/interpretation|booking form/);
  });

  it("8. wat is interpertation -> same entry as the clean spelling", () => {
    const typo = retrieve("wat is interpertation");
    const clean = retrieve("what is interpretation");
    expect(typo.top?.entryId).toBe(clean.top?.entryId);
  });

  it("9. rephrasings all hit the right entry (5 each)", () => {
    const interpretation = [
      "what is interpretation",
      "what does interpretation mean",
      "what is interpreting",
      "define interpretation",
      "tell me about interpretation",
    ];
    for (const q of interpretation) {
      expect(retrieve(q).top?.entryId, q).toBe(
        "services#what-interpretation-is",
      );
    }

    const booking = [
      "how to book",
      "how do I book an interpreter",
      "book an interpreter",
      "reserve an appointment",
      "steps to request an interpreter",
    ];
    for (const q of booking) {
      expect(retrieve(q).top?.entryId, q).toBe(
        "how-to-book#booking-an-interpreter-in-five-steps",
      );
    }

    const languages = [
      "what languages do you support",
      "which languages are supported",
      "do you support bengali",
      "is arabic available",
      "what language pairs do you offer",
    ];
    for (const q of languages) {
      expect(retrieve(q).top?.entryId, q).toBe("languages#confirmed-languages");
    }
  });
});

/**
 * Phase 2/3 — structure by default, and the two things that keep it honest.
 *
 * The 2026-12-08 change made a structured entry serve its layout for an ordinary
 * question, not only for one that happens to type a depth cue. That is a
 * behavioural change to every educational answer, so it is pinned here rather
 * than left to the eval alone.
 */
describe("depth — structured answers are served by default", () => {
  it("a glossary question gets its sub-points, not the flattened paragraph", () => {
    const a = knowledgeReply("what does triage mean", null)!;
    expect(a.debug.entryId).toBe("glossary#core-visit-terms");
    /* the point it asked about, and ONLY that point: five other terms would
     * have been a menu, which is what the eval flagged before the scoping
     * existed */
    expect(a.text).toMatch(/^- Triage is sorting patients by urgency$/m);
    expect(a.text).not.toMatch(/^- Intake/m);
    expect(a.text).not.toMatch(/^- Referral/m);
  });

  it("a question that names the whole list gets the whole list", () => {
    const a = knowledgeReply("what modes of interpreting are there", null)!;
    /* all three, because "modes of interpreting" is the entry's own subject and
     * not one member of it */
    expect(a.text).toMatch(/1\. Consecutive/);
    expect(a.text).toMatch(/2\. Simultaneous/);
    expect(a.text).toMatch(/3\. Sight translation/);
  });

  it("a yes/no question keeps the paragraph", () => {
    /* "can I cancel?" wants a yes, not six bullets that never say one */
    const a = knowledgeReply("can I cancel?", null)!;
    expect(a.text.split("\n").length).toBeLessThan(5);
    expect(a.text).not.toMatch(/^\s*[-•]\s/m);
  });

  it("every structured reply still cites its source", () => {
    for (const q of ["what does triage mean", "what modes of interpreting are there", "what happens during a session"]) {
      const a = knowledgeReply(q, null)!;
      expect(a.text, q).toMatch(/\n\nSource: /);
    }
  });

  it("a structured reply never invents a point the entry does not contain", () => {
    /* the reply is a SUBSET of the authored block — never new text */
    const entry = getKnowledge().entries.find((e) => e.id === "glossary#core-visit-terms")!;
    const a = knowledgeReply("what does consent mean", null)!;
    const body = a.text.split("\n\nSource: ")[0]!.replace(/^- /gm, "");
    for (const line of body.split("\n").filter(Boolean)) {
      expect(entry.structured, line).toContain(line);
    }
  });
});
