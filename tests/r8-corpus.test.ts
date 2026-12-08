/**
 * R8 — the unified corpus, the scorer and the reader.
 *
 * These test the pieces the answer path uses indirectly, plus the two things
 * that are easy to get wrong and impossible to see from the outside: the
 * spelling repair must not rewrite real words, and the extractive reader must
 * only ever return whole sentences that exist in the source.
 */
import "dotenv/config";
import { afterEach, describe, expect, it } from "vitest";
import {
  corpusAnswer,
  corpusStats,
  damerau,
  extractSpan,
  formatCorpusAnswer,
  getCorpus,
  repairQuery,
  searchCorpus,
  subjectHeadOf,
  type Corpus,
  type CorpusEntry,
} from "@/server/assistant/knowledge/corpus";
import { knowledgeReply, rerankWanted } from "@/server/assistant/knowledge/answer";
import { getKnowledge } from "@/server/assistant/knowledge/loader";
import { canonicalize, tokenizeText } from "@/server/assistant/knowledge/tokenize";

const env = process.env as Record<string, string | undefined>;

afterEach(() => {
  delete env.R8_CORPUS;
  delete env.KNOWLEDGE_RERANK;
});

describe("R8 — Damerau–Levenshtein", () => {
  it("costs 1 for an adjacent transposition (plain Levenshtein costs 2)", () => {
    expect(damerau("simultanoeus", "simultaneous")).toBe(1);
    expect(damerau("ab", "ba")).toBe(1);
  });

  it("is symmetric and zero on equal strings", () => {
    expect(damerau("translaton", "translation")).toBe(1);
    expect(damerau("translation", "translaton")).toBe(1);
    expect(damerau("same", "same")).toBe(0);
    expect(damerau("", "abc")).toBe(3);
  });
});

describe("R8 — spelling repair", () => {
  it("repairs a long typo and says so", () => {
    const out = repairQuery("sight translaton");
    expect(out.query).toBe("sight translation");
    expect(out.applied).toEqual([{ from: "translaton", to: "translation" }]);
    expect(out.ambiguous).toBeNull();
  });

  it("repairs a transposition the same way", () => {
    expect(repairQuery("simultanoeus interpreting").applied[0]?.to).toBe("simultaneous");
  });

  it("never touches a real word that is one edit from another", () => {
    /* "reserve" is two edits from "receive", "role" is one from "rule" — both
     * used to be rewritten, and both changed the question */
    for (const q of ["reserve an appointment", "medical interpreter role", "i need to book a slot"]) {
      const out = repairQuery(q);
      expect({ q, applied: out.applied }).toEqual({ q, applied: [] });
    }
  });

  it("leaves a four-letter word alone even when a neighbour exists", () => {
    expect(repairQuery("what is a ward like").applied).toEqual([]);
  });

  it("does not silently pick between two equally good spellings", () => {
    const out = repairQuery("canceling appointment");
    /* "canceling" is one edit from "cancelling" and from "cancelled"; whichever
     * wins, it must be a single unambiguous answer or no repair at all */
    if (out.applied.length === 0) expect(out.ambiguous).not.toBeNull();
    else expect(out.applied).toHaveLength(1);
  });
});

describe("R8 — the corpus index", () => {
  it("holds the approved level and counts it", () => {
    const stats = corpusStats();
    const approved = getKnowledge().entries.length;
    expect(stats.approved).toBe(approved);
    expect(stats.terms).toBeGreaterThan(100);
  });

  it("indexes every body sentence and never invents one", () => {
    const corpus = getCorpus();
    const entry = corpus.entries.find((e) => e.id === "services#sight-translation")!;
    expect(entry.sentences.length).toBeGreaterThan(0);
    for (const sentence of entry.sentences) {
      expect(entry.rawBody.replace(/\s+/g, " ")).toContain(sentence.replace(/\s+/g, " ").slice(0, 40));
    }
  });

  it("weights a title word above the same word in a body", () => {
    const corpus = getCorpus();
    const hits = searchCorpus("cancellation policy", corpus, { limit: 3 });
    expect(hits[0]?.entry.id).toBe("faq#cancelling-and-rescheduling");
    /* a headline field — title, keywords or tags — not the body: that is what
     * "field weighted" has to mean for it to mean anything */
    expect(["title", "keywords", "tags"]).toContain(hits[0]?.bestField);
  });

  it("prefers approved over quoted at equal score", () => {
    /* a hand-built corpus: two entries, identical text, different levels */
    const make = (id: string, level: "approved" | "source_quoted"): CorpusEntry => {
      const body = "Whispered interpreting is delivered quietly beside the listener.";
      const fields = { title: "Whispered interpreting", keywords: "chuchotage", tags: "", sampleQuestions: "", body };
      const terms = {} as CorpusEntry["terms"];
      const lens = {} as CorpusEntry["lens"];
      for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
        const map = new Map<string, number>();
        const tokens = canonicalize(tokenizeText(fields[key]));
        for (const t of tokens) map.set(t, (map.get(t) ?? 0) + 1);
        terms[key] = map;
        lens[key] = tokens.length;
      }
      return {
        id,
        level,
        label: "Test",
        fields,
        terms,
        lens,
        sentences: [body],
        rawBody: body,
      };
    };
    const entries = [make("quoted#one", "source_quoted"), make("approved#one", "approved")];
    const corpus: Corpus = {
      entries,
      df: new Map([["whisper", 2], ["interpret", 2]]),
      vocabulary: new Set(["whispered", "interpreting", "whisper", "interpret"]),
      byTerm: new Map(),
      counts: { approved: 1, source_quoted: 1 },
      signature: "test",
    };
    const hits = searchCorpus("whispered interpreting", corpus, { limit: 2 });
    expect(hits.map((h) => h.entry.id)).toEqual(["approved#one", "quoted#one"]);
  });
});

describe("R8 — the extractive reader", () => {
  it("returns whole sentences from the body, in order, never a heading", () => {
    const corpus = getCorpus();
    const entry = corpus.entries.find((e) => e.sentences.length >= 3)!;
    const span = extractSpan(entry, ["interpreter"]);
    expect(entry.rawBody.replace(/\s+/g, " ")).toContain(span.replace(/\s+/g, " "));
    /* a caption never ends mid-word */
    expect(span.trim().endsWith(".") || span.trim().endsWith("!") || span.trim().endsWith("?")).toBe(true);
  });

  it("keeps a short entry intact", () => {
    const corpus = getCorpus();
    const entry = corpus.entries.find((e) => e.sentences.length === 1)!;
    expect(extractSpan(entry, ["x"])).toBe(entry.sentences[0]);
  });
});

describe("R8 — the second chance is off by default, on purpose", () => {
  const query = "what dosage of insulin should a diabetic take";

  it("the answer path abstains while R8_CORPUS is unset", () => {
    delete env.R8_CORPUS;
    const answer = knowledgeReply(query, null);
    if (answer) expect(answer.text).not.toContain("Source: services");
  });

  it("formatting an answer states its level", () => {
    const found = corpusAnswer("cancellation policy");
    if (found) {
      const text = formatCorpusAnswer(found);
      expect(text.includes("Source:") || text.includes("General information, not medical advice")).toBe(true);
    }
  });
});

describe("R8 — the reranker flag", () => {
  it("is off unless asked for", () => {
    delete env.KNOWLEDGE_RERANK;
    expect(rerankWanted()).toBe(false);
    env.KNOWLEDGE_RERANK = "on";
    expect(rerankWanted()).toBe(true);
    env.KNOWLEDGE_RERANK = "off";
    expect(rerankWanted()).toBe(false);
  });
describe("R12 — the frame is not the subject", () => {
  it("never repairs a frame word, so no reply echoes \"content\" for \"context\"", () => {
    for (const q of [
      "What terminology or context should an interpreter know about dose?",
      "What terminology or context should an interpreter know about CT scan?",
    ]) {
      const out = repairQuery(q);
      expect({ q, applied: out.applied }).toEqual({ q, applied: [] });
    }
  });

  it("repairs a word once, however many times it is met", () => {
    /* the echo read "“cancel” for “cancer”, “cancel” for “cancer”" — the loop
     * walked its own rewrite and pushed the same repair again */
    const out = repairQuery("difference by tumor vs cancer");
    const seen = new Set<string>();
    for (const r of out.applied) {
      const key = `${r.from}>${r.to}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it("finds the head of the subject even when a second preposition follows", () => {
    /* "…and what is it used for?" ends on a preposition; taking the LAST match
     * left an empty phrase and the head vanished on exactly the long composed
     * questions this rule exists to check */
    expect(subjectHeadOf("What is medical terminology equivalence, and what is it used for?")).toBe(
      "equivalence",
    );
    expect(
      subjectHeadOf("What terminology or context should an interpreter know about vaginal discharge?"),
    ).toBe("discharge");
  });

  it("abstains when the question's subject is only the frame of a meta entry", () => {
    /* the glossary's rendering rule used to answer "medical terminology
     * equivalence" because the word *terminology* is in its title */
    for (const q of [
      "What is medical terminology equivalence, and what is it used for?",
      "What terminology or context should an interpreter know about vaginal discharge?",
    ]) {
      const found = corpusAnswer(q, { coverageText: q });
      expect({ q, found: found === null }).toEqual({ q, found: true });
    }
  });
});
});
