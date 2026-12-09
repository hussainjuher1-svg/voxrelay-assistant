/**
 * R3 step 3 — the drafting template.
 *
 * Every kept topic gets the six fields a medical interpreter and a linguist
 * will review:
 *
 *   short            one sentence, max 25 words
 *   plain_language   the longer explanation, plain words
 *   interpreter_note what the interpreter should do or watch for
 *   example_sentence a sentence showing the term in use
 *   common_confusions near-misses people mix up
 *   related_terms    terms worth cross-referencing
 *
 * THE RULE THIS SCRIPT EXISTS TO KEEP: a field is filled ONLY from text that
 * already exists in this repo (an approved knowledge entry, or the question
 * bank's own question text). Where that text does not exist, the field is
 * literally `[NEEDS EXPERT]` and stays that way until a reviewer writes it.
 * Nothing here calls a model, and nothing here writes a translation.
 *
 *   npm run topics:draft           # writes knowledge/drafts/topic-drafts.csv
 */
import "dotenv/config";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getKnowledgeOrThrow, type KbEntry } from "../src/server/assistant/knowledge/loader";
import { buildTopics, parseCsv, toCsv, type TopicRow } from "./topics-build";

export const NEEDS_EXPERT = "[NEEDS EXPERT]";
const MAX_SHORT_WORDS = 25;

const BANK = path.join(process.cwd(), "evals", "question_bank", "voxrelay_box_assistant_question_bank.csv");
const OUT = path.join(process.cwd(), "knowledge", "drafts", "topic-drafts.csv");

export type DraftField = {
  text: string;
  /** where the words came from: an entry id, "bank:question", or [NEEDS EXPERT] */
  source: string;
};

export type TopicDraft = {
  topic: string;
  questions: number;
  entryId: string;
  short: DraftField;
  plainLanguage: DraftField;
  interpreterNote: DraftField;
  exampleSentence: DraftField;
  commonConfusions: DraftField;
  relatedTerms: DraftField;
  /** how many of the six fields still need a human */
  needsExpert: number;
};

/** Split an answer into sentences without inventing any text. */
export function sentences(text: string): string[] {
  return text
    .replace(/\{\{[^}]*\}\}/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function words(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Cut at a word boundary, never mid-word, and never above the limit. */
export function clampWords(text: string, max: number = MAX_SHORT_WORDS): string {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= max) return parts.join(" ");
  return `${parts.slice(0, max).join(" ").replace(/[,;:]$/, "")}`;
}

/**
 * Build one draft from the covering entry (if any) and the bank's own
 * questions for that topic.
 */
export function draftTopic(row: TopicRow, entry: KbEntry | null, bankQuestions: string[]): TopicDraft {
  const fields: Record<string, DraftField> = {
    short: { text: NEEDS_EXPERT, source: NEEDS_EXPERT },
    plain_language: { text: NEEDS_EXPERT, source: NEEDS_EXPERT },
    interpreter_note: { text: NEEDS_EXPERT, source: NEEDS_EXPERT },
    example_sentence: { text: NEEDS_EXPERT, source: NEEDS_EXPERT },
    common_confusions: { text: NEEDS_EXPERT, source: NEEDS_EXPERT },
    related_terms: { text: NEEDS_EXPERT, source: NEEDS_EXPERT },
  };

  if (entry) {
    const sents = sentences(entry.answer);
    if (sents[0]) {
      /* "short" is the entry's first sentence, cut to the word limit — the
       * words are the entry's, only the length is ours. */
      fields.short = { text: clampWords(sents[0]), source: `${entry.id} (first sentence)` };
    }
    if (sents.length > 1) {
      fields.plain_language = {
        text: sents.slice(1).join(" "),
        source: `${entry.id} (remaining sentences)`,
      };
    }
    /* An interpreter note only exists if the entry already states guidance.
     * We look for the entry's own sentence about what an interpreter does —
     * we do not write one. */
    const noteSentence = sents.find((s) =>
      /\binterpreters?\b|\bask (?:for|the)\b|\brepeat\b|\brender\b|\bclarif(?:y|ication)\b/i.test(s),
    );
    if (noteSentence) {
      fields.interpreter_note = { text: noteSentence, source: `${entry.id} (guidance sentence)` };
    }
    if (entry.keywords.length > 0) {
      fields.related_terms = {
        text: entry.keywords.slice(0, 8).join(", "),
        source: `${entry.id} (keywords)`,
      };
    }
    const vs = entry.title.match(/^(.+?)\s+(?:vs\.?|versus|compared with)\s+(.+)$/i);
    if (vs) {
      fields.common_confusions = {
        text: `${vs[1]!.trim()} vs ${vs[2]!.trim()}`,
        source: `${entry.id} (title)`,
      };
    }
  }

  /* A bank question is a real example of the question this topic answers; it
   * is quoted, not paraphrased. */
  if (bankQuestions[0]) {
    fields.example_sentence = {
      text: bankQuestions[0],
      source: "bank:question (verbatim)",
    };
  }

  const needsExpert = Object.values(fields).filter((f) => f.text === NEEDS_EXPERT).length;
  return {
    topic: row.topic,
    questions: row.questions,
    entryId: entry?.id ?? "",
    short: fields.short!,
    plainLanguage: fields.plain_language!,
    interpreterNote: fields.interpreter_note!,
    exampleSentence: fields.example_sentence!,
    commonConfusions: fields.common_confusions!,
    relatedTerms: fields.related_terms!,
    needsExpert,
  };
}

export function buildDrafts(): TopicDraft[] {
  const topics = buildTopics().filter((t) => !t.exclude);
  const bank = parseCsv(readFileSync(BANK, "utf8"));
  const approved = new Map(getKnowledgeOrThrow().entries.map((e) => [e.id, e]));

  /* topic -> the bank's own questions, most common wording first */
  const questions = new Map<string, Map<string, number>>();
  for (const r of bank) {
    const topic = (r["topic"] ?? "").trim().replace(/\s+/g, " ");
    const q = (r["question"] ?? "").trim();
    if (!q) continue;
    const bucket = questions.get(topic) ?? new Map<string, number>();
    bucket.set(q, (bucket.get(q) ?? 0) + 1);
    questions.set(topic, bucket);
  }

  return topics.map((t) => {
    const bucket = questions.get(t.topic);
    const bankQuestions = bucket
      ? [...bucket.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([q]) => q)
      : [];
    return draftTopic(t, t.entryId ? approved.get(t.entryId) ?? null : null, bankQuestions);
  });
}

/** The review sheet's `draft` cell: all six fields, labelled, nothing hidden. */
export function draftCell(d: TopicDraft): string {
  return [
    `short: ${d.short.text}`,
    `plain: ${d.plainLanguage.text}`,
    `interpreter_note: ${d.interpreterNote.text}`,
    `example: ${d.exampleSentence.text}`,
    `confusions: ${d.commonConfusions.text}`,
    `related: ${d.relatedTerms.text}`,
  ].join(" | ");
}

function main() {
  const drafts = buildDrafts();
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(
    OUT,
    toCsv(
      [
        "topic",
        "questions",
        "entry_id",
        "short",
        "short_source",
        "plain_language",
        "plain_language_source",
        "interpreter_note",
        "interpreter_note_source",
        "example_sentence",
        "example_sentence_source",
        "common_confusions",
        "common_confusions_source",
        "related_terms",
        "related_terms_source",
        "fields_needing_expert",
      ],
      drafts.map((d) => ({
        topic: d.topic,
        questions: d.questions,
        entry_id: d.entryId,
        short: d.short.text,
        short_source: d.short.source,
        plain_language: d.plainLanguage.text,
        plain_language_source: d.plainLanguage.source,
        interpreter_note: d.interpreterNote.text,
        interpreter_note_source: d.interpreterNote.source,
        example_sentence: d.exampleSentence.text,
        example_sentence_source: d.exampleSentence.source,
        common_confusions: d.commonConfusions.text,
        common_confusions_source: d.commonConfusions.source,
        related_terms: d.relatedTerms.text,
        related_terms_source: d.relatedTerms.source,
        fields_needing_expert: d.needsExpert,
      })),
    ),
  );

  const full = drafts.filter((d) => d.needsExpert === 0).length;
  const partial = drafts.filter((d) => d.needsExpert > 0 && d.needsExpert < 6).length;
  const none = drafts.filter((d) => d.needsExpert === 6).length;
  const fieldTotals: Record<string, number> = {};
  for (const key of ["short", "plainLanguage", "interpreterNote", "exampleSentence", "commonConfusions", "relatedTerms"] as const) {
    fieldTotals[key] = drafts.filter((d) => d[key].text !== NEEDS_EXPERT).length;
  }
  console.log(`drafted topics : ${drafts.length}`);
  console.log(`  all six fields filled : ${full}`);
  console.log(`  partly filled         : ${partial}`);
  console.log(`  nothing but [NEEDS EXPERT]: ${none}`);
  console.log("fields filled (of drafted topics):");
  for (const [k, v] of Object.entries(fieldTotals)) console.log(`  ${k.padEnd(18)} ${v}`);
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)}`);
}

if (process.argv[1]?.endsWith("topics-draft.ts")) main();
