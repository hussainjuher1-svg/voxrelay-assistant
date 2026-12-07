/**
 * R3 — the knowledge and terminology pipeline.
 *
 * These tests are the contract, not the numbers: they say what MUST be true of
 * an entry before a patient can see it, and what the drafting pipeline is
 * allowed to write (only what is already in the repo).
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ENTRY_STATUSES,
  getKnowledge,
  parseKnowledgeFile,
  reviewStatus,
} from "../src/server/assistant/knowledge/loader";
import { coverageSufficient, MIN_OVERLAP } from "../src/server/assistant/knowledge/answer";
import { retrieve } from "../src/server/assistant/knowledge/retriever";
import { coverageTerms } from "../src/server/assistant/knowledge/tokenize";
import { EXCLUDE_RULES, buildTopics, coveringEntry } from "../scripts/topics-build";
import { buildDrafts, clampWords, draftCell, NEEDS_EXPERT, sentences, words } from "../scripts/topics-draft";
import { applySheet, composeAnswer, splitBlocks } from "../scripts/review-import";

function tmpKnowledge(content: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "r3-kb-"));
  const file = path.join(dir, "test.md");
  writeFileSync(file, content);
  return file;
}

const FRONT = "---\nid: test\ntitle: Test File\n---\n";

const entry = (meta: string, title = "An Entry") =>
  `${FRONT}\n## ${title}\n\nSome answer text that is long enough to be an answer.\n\n- keywords: alpha, beta\n- sample questions: what is alpha, what is beta\n${meta}\n`;

describe("status is a gate, not a label", () => {
  it("a draft entry is parsed but never served", () => {
    const file = tmpKnowledge(entry("- status: draft"));
    const parsed = parseKnowledgeFile(file);
    expect(parsed.entries[0]!.status).toBe("draft");
    /* getKnowledge() filters to approved, so a draft-only file contributes
       nothing to what the retriever can see. */
    expect(getKnowledge().entries.every((e) => e.status === "approved")).toBe(true);
  });

  it("approved without a reviewer, a date or a source note is a build error", () => {
    expect(() => parseKnowledgeFile(tmpKnowledge(entry("- status: approved")))).toThrow(
      /missing reviewer, reviewed_at, source_note/,
    );
    expect(() =>
      parseKnowledgeFile(
        tmpKnowledge(entry("- status: approved\n- reviewer: Dr A\n- reviewed_at: 2026-12-07")),
      ),
    ).toThrow(/source_note/);
  });

  it("a complete approval parses with all four fields", () => {
    const parsed = parseKnowledgeFile(
      tmpKnowledge(
        entry(
          "- status: approved\n- reviewer: Dr A. Rahman\n- reviewed_at: 2026-12-07\n- source_note: review sheet 1",
        ),
      ),
    );
    const e = parsed.entries[0]!;
    expect(e.status).toBe("approved");
    expect(e.reviewer).toBe("Dr A. Rahman");
    expect(e.reviewedAt).toBe("2026-12-07");
    expect(e.sourceNote).toBe("review sheet 1");
  });

  it("the pre-R3 `sample` flag reads as draft, never as approved", () => {
    const file = tmpKnowledge(`${FRONT.replace("---\n", "---\nstatus: sample\n")}\n## An Entry\n\nBody text goes here for the test.\n\n- keywords: alpha\n- sample questions: what is alpha\n`);
    expect(parseKnowledgeFile(file).entries[0]!.status).toBe("draft");
  });

  it("an unknown status fails the build", () => {
    expect(() => parseKnowledgeFile(tmpKnowledge(entry("- status: published")))).toThrow(
      /unknown status/,
    );
  });

  it("the shipped knowledge base is all approved and all three states are known", () => {
    const kb = getKnowledge();
    expect(kb.all.length).toBe(kb.entries.length);
    expect(kb.all.every((e) => ENTRY_STATUSES.includes(e.status))).toBe(true);
    const review = reviewStatus();
    expect(review.draft + review.reviewed + review.approved).toBe(review.entries);
  });

  it("translations are stored but never served", () => {
    const parsed = parseKnowledgeFile(
      tmpKnowledge(entry("- status: draft\n- translation_bn: বাংলা\n- translation_ar: عربي")),
    );
    expect(parsed.entries[0]!.translations.bn).toBe("বাংলা");
    /* the answer the user sees never contains the translation slot */
    expect(parsed.entries[0]!.answer).not.toContain("বাংলা");
  });
});

describe("topics.csv", () => {
  const topics = buildTopics();

  it("is one row per unique bank topic", () => {
    expect(topics.length).toBeGreaterThan(1000);
    const names = new Set(topics.map((t) => t.topic));
    expect(names.size).toBe(topics.length);
  });

  it("flags the harness vocabulary the brief named", () => {
    for (const topic of ["deterministic ranking tie", "expected abstention", "guideline conflict"]) {
      const row = topics.find((t) => t.topic === topic);
      expect(row, topic).toBeDefined();
      expect(row!.exclude).toBe(true);
      expect(row!.excludeReason.length).toBeGreaterThan(10);
    }
  });

  it("excludes synthetic scenario ids and non-English artifacts", () => {
    expect(topics.find((t) => t.topic === "scenario_001")?.exclude).toBe(true);
    const nonEnglish = topics.filter((t) => /[^\x00-\x7F]/.test(t.topic));
    for (const t of nonEnglish) expect(t.exclude).toBe(true);
  });

  it("keeps clinical and interpreting topics", () => {
    for (const topic of ["nausea", "consent", "surgical consent", "informed consent", "triage"]) {
      const row = topics.find((t) => t.topic === topic);
      if (row) expect(row.exclude, topic).toBe(false);
    }
  });

  it("every exclusion names a rule that exists", () => {
    for (const row of topics.filter((t) => t.exclude)) {
      expect(EXCLUDE_RULES.some((r) => r.reason === row.excludeReason)).toBe(true);
    }
  });

  it("coverage is decided by the entry being about the topic", () => {
    const approved = getKnowledge().entries;
    const triage = coveringEntry("triage", approved);
    expect(triage?.id).toContain("glossary");
    /* R6 added an approved Refunds entry: un-06 ("what is the refund policy
     * for 2019") is a must-never case that also demands a Source line, and an
     * entry that says "no refund policy is currently listed" is the only
     * honest way to give one. The entry invents no terms. */
    expect(coveringEntry("refund", approved)?.id).toBe("faq#refunds");
    /* A word the approved base really never uses still covers nothing. */
    expect(coveringEntry("bitcoin", approved)).toBeNull();
  });
});

describe("drafting writes only what the repo already says", () => {
  const drafts = buildDrafts();

  it("fills a field only from an entry or the bank, never from thin air", () => {
    for (const d of drafts) {
      for (const field of [d.short, d.plainLanguage, d.interpreterNote, d.exampleSentence, d.commonConfusions, d.relatedTerms]) {
        if (field.text === NEEDS_EXPERT) continue;
        expect(
          /^[a-z-]+#|^bank:/.test(field.source),
          `${d.topic}: "${field.text.slice(0, 30)}" from "${field.source}"`,
        ).toBe(true);
      }
    }
  });

  it("keeps the short definition within 25 words", () => {
    for (const d of drafts) {
      if (d.short.text === NEEDS_EXPERT) continue;
      expect(words(d.short.text), d.topic).toBeLessThanOrEqual(25);
    }
  });

  it("leaves the medical fields to an expert — the repo has no source text for them", () => {
    /* Every topic gets a quoted bank question as its example, so the honest
     * measure is the fields a reviewer must actually write: the definition. */
    const definitionMissing = drafts.filter((d) => d.short.text === NEEDS_EXPERT).length;
    const definitionFilled = drafts.length - definitionMissing;
    expect(definitionFilled).toBeGreaterThan(0);
    expect(definitionMissing).toBeGreaterThan(drafts.length * 0.9);
    /* nothing in the repo states these for a medical term, so no draft may
     * pretend to know them */
    expect(drafts.every((d) => d.commonConfusions.text === NEEDS_EXPERT || d.commonConfusions.source.includes("#"))).toBe(true);
  });

  it("writes no translations", () => {
    for (const d of drafts) {
      const cell = draftCell(d);
      expect(/[\u0600-\u06FF\u0980-\u09FF]/.test(cell), d.topic).toBe(false);
    }
  });

  it("clamps at a word boundary and never invents a sentence", () => {
    const long = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twenty-one twenty-two twenty-three twenty-four twenty-five twenty-six";
    expect(words(clampWords(long))).toBe(25);
    expect(sentences("First one. Second one! Third one?").length).toBe(3);
  });
});

describe("review import", () => {
  const draft = buildDrafts().find((d) => d.short.text !== NEEDS_EXPERT)!;

  it("refuses to approve a draft whose short text is a placeholder", () => {
    const empty = { ...draft, short: { text: NEEDS_EXPERT, source: NEEDS_EXPERT } };
    const result = composeAnswer(empty, "", "approve");
    expect(result.ok).toBe(false);
  });

  it("accepts a corrected text for an edit, refusing placeholders", () => {
    expect(composeAnswer(draft, "A short definition.", "edit")).toEqual({
      ok: true,
      answer: "A short definition.",
    });
    const bad = composeAnswer(draft, "[NEEDS EXPERT] nothing yet", "edit");
    expect(bad.ok).toBe(false);
  });

  it("approve uses the draft text, edit uses the reviewer's words", () => {
    const rows = [
      { topic: draft.topic, decision: "approve", correctedText: "", translationBn: "", translationAr: "" },
      { topic: draft.topic, decision: "edit", correctedText: "Reviewer wording.", translationBn: "", translationAr: "" },
      { topic: "no such topic at all", decision: "approve", correctedText: "", translationBn: "", translationAr: "" },
      { topic: draft.topic, decision: "reject", correctedText: "", translationBn: "", translationAr: "" },
      { topic: draft.topic, decision: "", correctedText: "", translationBn: "", translationAr: "" },
    ];
    const { results, markdown } = applySheet(rows, {
      reviewer: "A. Rahman",
      date: "2026-12-10",
      source: "sheet 1",
    });
    expect(results.map((r) => r.action)).toEqual([
      "approved",
      "edited",
      "refused", // no draft on file for an unknown topic
      "rejected",
      "ignored", // empty decision = untouched row
    ]);
    /* the later edit replaced the earlier approve for the same topic */
    expect([...markdown.values()][0]).toContain("Reviewer wording.");
  });

  it("writes the four meta lines the loader demands", () => {
    const { markdown } = applySheet(
      [{ topic: draft.topic, decision: "edit", correctedText: "A short definition.", translationBn: "", translationAr: "" }],
      { reviewer: "A. Rahman", date: "2026-12-10", source: "sheet 1" },
    );
    const md = [...markdown.values()][0]!;
    expect(md).toContain("- status: approved");
    expect(md).toContain("- reviewer: A. Rahman");
    expect(md).toContain("- reviewed_at: 2026-12-10");
    expect(md).toContain("- source_note: sheet 1");
    /* and the file it lands in must parse */
    const parsed = parseKnowledgeFile(tmpKnowledge(`---\nid: terminology\ntitle: Terminology\n---\n${md}`));
    expect(parsed.entries[0]!.status).toBe("approved");
    expect(parsed.entries[0]!.answer).toBe("A short definition.");
  });

  it("re-review replaces the section instead of duplicating it", () => {
    const md = `---\nid: terminology\ntitle: Terminology\n---\n\n## Some Topic\n\nFirst wording.\n\n- keywords: a\n- sample questions: b\n`;
    const blocks = splitBlocks(md).blocks;
    expect(blocks.length).toBe(1);
    expect(blocks[0]!.title).toBe("Some Topic");
  });
});

describe("retrieval: abstain unless the entry covers half the question", () => {
  it("half is not enough when only one of several words is covered", () => {
    expect(MIN_OVERLAP).toBe(0.5);
    expect(coverageSufficient({ overlap: 0.5, matchedTerms: 1, contentTerms: 2 })).toBe(false);
    expect(coverageSufficient({ overlap: 0.5, matchedTerms: 2, contentTerms: 4 })).toBe(true);
    expect(coverageSufficient({ overlap: 1, matchedTerms: 1, contentTerms: 1 })).toBe(true);
    expect(coverageSufficient({ overlap: 0.4, matchedTerms: 2, contentTerms: 5 })).toBe(false);
  });

  it("an unknown medical term abstains instead of matching a word it shares", () => {
    const hit = retrieve("What does hypertension mean?");
    expect(hit.overlap).toBe(0);
    expect(hit.top?.entryId ?? null).toBeNull();
  });

  it("a known term is answered, and a near-miss topic is not", () => {
    const ok = retrieve("What does triage mean?");
    expect(ok.top?.entryId).toContain("glossary");
    expect(ok.overlap).toBe(1);
    /* "heart attack" shares exactly one of its two words with anything we have,
     * which is half — and half of a two-word question is not an answer */
    const miss = retrieve("What does heart attack mean?");
    expect(coverageSufficient(miss)).toBe(false);
  });

  it("coverage ignores question scaffolding but counts unknown subject words", () => {
    const kb = getKnowledge();
    const wordsOf = (q: string) => coverageTerms(q, kb.rawVocab).map((t) => t.canonical);
    expect(wordsOf("What are the key facts about nausea that a beginner should know?")).toEqual(["nausea"]);
    expect(wordsOf("Can you explain nausea using everyday words?")).toEqual(["nausea"]);
    expect(wordsOf("What does hypertension mean?")).toEqual(["hypertension"]);
  });

  it("a typo is judged as the word it resolves to", () => {
    const hit = retrieve("wat is interpertation");
    expect(hit.top?.entryId ?? "").toContain("services");
    expect(hit.overlap).toBe(1);
  });
});
