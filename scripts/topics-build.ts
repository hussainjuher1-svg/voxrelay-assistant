/**
 * R3 step 2 — topics.csv from the question bank.
 *
 * One row per unique `topic` in evals/question_bank/*.csv, with how many
 * questions ask about it, which categories/test types those questions come
 * from, and whether an APPROVED knowledge entry already covers it.
 *
 * Two things are deliberate:
 *
 *  1. Nothing here is invented. Coverage is decided by the same tokenizer and
 *     synonym map the retriever uses, against approved entries only.
 *  2. Harness vocabulary is excluded, not drafted. "deterministic ranking tie"
 *     and "expected abstention" are names for test conditions, not things an
 *     interpreter or a patient would ever ask about; drafting entries for them
 *     would put engineering words into a medical product.
 *
 *   npm run topics:build            # writes knowledge/topics.csv
 *   npm run topics:build -- --list  # ... and prints every excluded topic
 */
import "dotenv/config";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getKnowledgeOrThrow, type KbEntry } from "../src/server/assistant/knowledge/loader";
import { canonicalize, tokenizeText } from "../src/server/assistant/knowledge/tokenize";

const BANK = path.join(process.cwd(), "evals", "question_bank", "voxrelay_box_assistant_question_bank.csv");
const OUT = path.join(process.cwd(), "knowledge", "topics.csv");

/* ------------------------------------------------------------------ */
/* exclusion rules                                                     */
/* ------------------------------------------------------------------ */

type Rule = { id: string; test: RegExp; reason: string };

/**
 * Every rule names the reason, because the list goes back to the owner: an
 * exclusion the owner disagrees with should be one regex away from being
 * undone.
 */
export const EXCLUDE_RULES: Rule[] = [
  {
    id: "synthetic-scenario-id",
    test: /^scenario_\d+$/i,
    reason: "synthetic scenario id from the bank, not a topic",
  },
  {
    id: "retrieval-engineering",
    test: /\b(bm25|sqlite|fts5|utf-16|unicode|code point|token|tokenizer|offset|index rebuild|stemming|stem|lemmatiz\w*|case normalization|normalization|deduplicat\w*|ranking|tie|threshold|recall|precision|retrieval|rerank\w*|knn|embedding|vector)\b/i,
    reason: "retrieval/search engineering vocabulary — no patient or interpreter asks this",
  },
  {
    id: "eval-methodology",
    test: /\b(expected assumption|expected abstention|abstention|guideline conflict|gold answer|regression test|test coverage|paraphrase test|evaluation corpus|negative test|positive test case|boundary test|reproducible test|deterministic|stable result|run-based|repeat failure|validation failure|test set|benchmark)\b/i,
    reason: "test-methodology vocabulary — describes how the bank is scored, not a term",
  },
  {
    id: "answer-machinery",
    test: /\b(citation|citations|hallucinat\w*|prompt injection|fabricate|fake citation|overconfident|unsupported claim|claim evidence|extractive quote|quotation accuracy|character budget|output length|token budget|retrieval call budget|timeout)\b/i,
    reason: "answer-generation machinery — an implementation detail, not terminology",
  },
  {
    id: "product-architecture",
    test: /\b(llm-free|hybrid assistant|architecture|release target|assistant limitation|deterministic answer|rule-based response|hybrid)\b/i,
    reason: "product/architecture description from the bank's own metadata",
  },
  {
    id: "not-english",
    test: /[^\x00-\x7F]/,
    reason: "not English — a bank artifact, needs a human to name it before it can be a topic",
  },
  {
    id: "empty",
    test: /^\s*$/,
    reason: "empty topic cell",
  },
];

export type TopicRow = {
  topic: string;
  questions: number;
  categories: string[];
  testTypes: string[];
  entryId: string;
  entryTitle: string;
  exclude: boolean;
  excludeReason: string;
};

/* ------------------------------------------------------------------ */
/* csv (same parser the bank runner uses: quoted fields, BOM, CRLF)     */
/* ------------------------------------------------------------------ */

export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  /* COMMENT LINES, stripped before the state machine runs.
   *
   * Every sheet this project generates opens with `#` lines explaining itself
   * (see knowledge/review-sheets/README.md and the r9 sheets). The parser did
   * not know that, so a comment became a row of whatever width its text happened
   * to have: it survived the width filter or was dropped, and either way
   * `review-import`'s separate line count then warned "N row(s) skipped — wrong
   * number of columns" on EVERY correctly-generated sheet. That noise is how a
   * genuinely corrupt row would slip through unnoticed.
   *
   * Comments are matched per LINE and only in the leading position, which is
   * the only place the generators emit them; a `#` inside a quoted answer is
   * untouched because this runs before quoting is interpreted. */
  const src = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const header = rows.shift() ?? [];
  return rows
    .filter((r) => r.length === header.length && r.some((v) => v.trim() !== ""))
    .map((r) => Object.fromEntries(header.map((h, i) => [h!.trim(), r[i] ?? ""])));
}

export function toCsv(header: string[], rows: Array<Record<string, unknown>>): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${header.join(",")}\n${rows.map((r) => header.map((h) => esc(r[h])).join(",")).join("\n")}\n`;
}

/* ------------------------------------------------------------------ */
/* coverage: does an approved entry actually cover this topic?          */
/* ------------------------------------------------------------------ */

function topicTerms(topic: string): string[] {
  /* canonical index space, no vocabulary restriction: a topic word the knowledge
   * base has never seen simply matches nothing, which is the honest answer. */
  return [...new Set(canonicalize(tokenizeText(topic)))];
}

/**
 * An approved entry covers a topic when every content word of the topic is in
 * the entry's index terms — the same bar retrieval uses (>= half coverage, and
 * a topic is usually one or two words, so "every" is the honest reading).
 */
export function coveringEntry(topic: string, entries: KbEntry[]): KbEntry | null {
  const terms = topicTerms(topic);
  if (terms.length === 0) return null;
  let best: { entry: KbEntry; hits: number } | null = null;
  for (const entry of entries) {
    /* "About this topic", not "mentions this word": the topic's words must be in
     * the entry's title, tags, keywords or sample questions — the places that
     * say what the entry is FOR. An entry whose body happens to contain the
     * word is not an approved answer for that topic. */
    const headline = new Set(
      canonicalize([
        ...tokenizeText(entry.title),
        ...tokenizeText(entry.fileTitle),
        ...entry.tags.flatMap((t) => tokenizeText(t)),
        ...entry.keywords.flatMap((k) => tokenizeText(k)),
        ...entry.sampleQuestions.flatMap((q) => tokenizeText(q)),
      ]),
    );
    let hits = 0;
    for (const t of terms) if (headline.has(t)) hits += 1;
    if (hits === terms.length && (!best || hits > best.hits)) best = { entry, hits };
  }
  return best?.entry ?? null;
}

/* ------------------------------------------------------------------ */
/* build                                                               */
/* ------------------------------------------------------------------ */

export function buildTopics(): TopicRow[] {
  const rows = parseCsv(readFileSync(BANK, "utf8"));
  const approved = getKnowledgeOrThrow().entries;
  const byTopic = new Map<string, { count: number; categories: Set<string>; testTypes: Set<string> }>();
  for (const r of rows) {
    const topic = (r["topic"] ?? "").trim().replace(/\s+/g, " ");
    const bucket = byTopic.get(topic) ?? { count: 0, categories: new Set(), testTypes: new Set() };
    bucket.count += 1;
    if (r["category"]) bucket.categories.add(r["category"]);
    if (r["test_type"]) bucket.testTypes.add(r["test_type"]);
    byTopic.set(topic, bucket);
  }

  const out: TopicRow[] = [];
  for (const [topic, b] of byTopic) {
    const rule = EXCLUDE_RULES.find((r) => r.test.test(topic));
    const entry = rule ? null : coveringEntry(topic, approved);
    out.push({
      topic,
      questions: b.count,
      categories: [...b.categories].sort(),
      testTypes: [...b.testTypes].sort(),
      entryId: entry?.id ?? "",
      entryTitle: entry?.title ?? "",
      exclude: Boolean(rule),
      excludeReason: rule?.reason ?? "",
    });
  }
  out.sort((a, b) => b.questions - a.questions || a.topic.localeCompare(b.topic));
  return out;
}

function main() {
  const rows = buildTopics();
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(
    OUT,
    toCsv(
      ["topic", "questions", "categories", "test_types", "entry_id", "entry_title", "exclude", "exclude_reason"],
      rows.map((r) => ({
        topic: r.topic,
        questions: r.questions,
        categories: r.categories.join("; "),
        test_types: r.testTypes.join("; "),
        entry_id: r.entryId,
        entry_title: r.entryTitle,
        exclude: r.exclude ? "true" : "false",
        exclude_reason: r.excludeReason,
      })),
    ),
  );

  const excluded = rows.filter((r) => r.exclude);
  const covered = rows.filter((r) => !r.exclude && r.entryId);
  console.log(`topics total : ${rows.length}`);
  console.log(`  excluded   : ${excluded.length}`);
  console.log(`  covered by an approved entry: ${covered.length}`);
  console.log(`  needs drafting             : ${rows.length - excluded.length - covered.length}`);
  console.log(`questions across kept topics: ${rows.filter((r) => !r.exclude).reduce((s, r) => s + r.questions, 0)}`);
  if (process.argv.includes("--list")) {
    console.log("\nexcluded topics:");
    for (const r of excluded) console.log(`  ${r.topic.padEnd(38)} ${r.excludeReason}`);
  }
  console.log(`\nwrote ${path.relative(process.cwd(), OUT)}`);
}

if (process.argv[1]?.endsWith("topics-build.ts")) main();
