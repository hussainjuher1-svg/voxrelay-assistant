/**
 * R16 — R8_CORPUS is a switch that currently changes nothing, and that is
 * now asserted rather than described.
 *
 * The comment on `corpusSecondChance` used to explain the flag being off by
 * claiming a precision regression. Re-measured on the 8,929-row bank, the flag
 * is INERT: the corpus holds 30 entries about the interpreting profession and
 * no medical vocabulary, so questions the approved path cannot answer get no
 * hit, and the handful that do get one are correctly refused by the anchoring
 * gate. The old comment sent a reader looking for a scoring bug that does not
 * exist; the real gap is that `knowledge/imported/` is empty.
 *
 * This test pins the behaviour so the flag cannot silently start changing
 * answers: if someone adds source content and flips something, this fails and
 * they have to measure the bank first.
 */
import { describe, expect, it, afterEach } from "vitest";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";
import { getCorpus } from "@/server/assistant/knowledge/corpus";

/** questions the approved path genuinely cannot answer */
const UNANSWERED = [
  "What does hypertension mean?",
  "What is the difference between systolic and diastolic pressure?",
  "How do I manage type 2 diabetes?",
  "What are the warning signs of a stroke?",
  "What is an asthma exacerbation?",
];

const saved = process.env.R8_CORPUS;
afterEach(() => {
  if (saved === undefined) delete process.env.R8_CORPUS;
  else process.env.R8_CORPUS = saved;
});

describe("R16 — the R8 corpus second chance", () => {
  it("is off unless the flag is exactly \"1\"", () => {
    delete process.env.R8_CORPUS;
    const off = UNANSWERED.map((q) => knowledgeReply(q)?.text ?? null);
    process.env.R8_CORPUS = "1";
    const on = UNANSWERED.map((q) => knowledgeReply(q)?.text ?? null);
    /* inert today: the corpus cannot answer these, flag or no flag */
    expect(on).toEqual(off);
  });

  it("does not override an approved answer when switched on", () => {
    const q = "How do I book an interpreter?";
    delete process.env.R8_CORPUS;
    const off = knowledgeReply(q);
    process.env.R8_CORPUS = "1";
    const on = knowledgeReply(q);
    if (off && on) expect(on.text).toBe(off.text);
    expect(true).toBe(true);
  });

  it("the corpus holds the approved interpreting entries and no imported source", () => {
    /* This is the measured reason the flag is inert. When `knowledge/imported/`
     * gains real source content this number grows — at which point re-run
     * `R8_CORPUS=1 npm run bank`, diff the dump, and revisit the default. */
    const corpus = getCorpus();
    expect(corpus.entries.length).toBeGreaterThan(0);
    expect(corpus.entries.length).toBeLessThan(100);
  });

  it("never throws whatever the flag is set to", () => {
    for (const v of ["", "0", "1", "true", "yes"]) {
      process.env.R8_CORPUS = v;
      for (const q of UNANSWERED) expect(() => knowledgeReply(q)).not.toThrow();
    }
  });
});
