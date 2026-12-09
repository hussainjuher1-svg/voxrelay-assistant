/**
 * R3 step 4b — import returned review sheets.
 *
 *   npm run review:import -- <sheet.csv> [...] \
 *     --reviewer="A. Rahman, medical interpreter" \
 *     --date=2026-12-10 [--source="VoxRelay terminology review, Dec 2026"] [--dry-run]
 *
 * What it does, row by row:
 *
 *   approve  the topic becomes an approved entry. The answer is built from the
 *            draft's own `short` + `plain` fields. If either is still
 *            [NEEDS EXPERT] the row is REFUSED — an unapproved draft must never
 *            become a served answer.
 *   edit     same, but the answer is `corrected_text`, which must be non-empty
 *            and placeholder-free.
 *   reject   recorded in the rejection log; no entry is written.
 *   skip/""  ignored (partial sheets are safe to return).
 *
 * Approved entries land in knowledge/terminology.md, merged by topic: a
 * re-review replaces the old section instead of duplicating it. Reviewer, date
 * and source note go into the entry's own meta lines, and the loader refuses to
 * serve an approved entry that is missing any of them.
 */
import "dotenv/config";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  getKnowledgeOrThrow,
  normalizeLineEndings,
  resetKnowledgeCache,
} from "../src/server/assistant/knowledge/loader";
import { buildDrafts, NEEDS_EXPERT, type TopicDraft } from "./topics-draft";
import { parseCsv } from "./topics-build";

const FILE = path.join(process.cwd(), "knowledge", "terminology.md");
const LOG = path.join(process.cwd(), "knowledge", "review-sheets", "import-log.jsonl");
const REJECTED = path.join(process.cwd(), "knowledge", "review-sheets", "rejected.csv");

export type ImportRow = {
  topic: string;
  decision: string;
  correctedText: string;
  translationBn: string;
  translationAr: string;
};

export type ImportResult = {
  topic: string;
  action: "approved" | "edited" | "rejected" | "ignored" | "refused";
  reason?: string;
  answer?: string;
};

const PLACEHOLDER = /\[(?:NEEDS EXPERT|TODO|TBD|SAMPLE)[^\]]*\]|\bTODO\b|\bFIXME\b/i;

export function titleCase(topic: string): string {
  return topic
    .split(/\s+/)
    .map((w) => (w.length <= 2 && w === w.toLowerCase() ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join(" ");
}

/** Compose the served answer for an approved draft (short + plain). */
export function composeAnswer(draft: TopicDraft | undefined, corrected: string, decision: string) {
  if (decision === "edit") {
    const text = corrected.trim().replace(/\s+/g, " ");
    if (!text) return { ok: false as const, reason: "edit without corrected_text" };
    if (PLACEHOLDER.test(text)) return { ok: false as const, reason: "corrected_text contains a placeholder" };
    return { ok: true as const, answer: text };
  }
  if (!draft) return { ok: false as const, reason: "no draft on file for this topic" };
  const short = draft.short.text;
  const plain = draft.plainLanguage.text === NEEDS_EXPERT ? "" : draft.plainLanguage.text;
  if (short === NEEDS_EXPERT) {
    return { ok: false as const, reason: "draft has [NEEDS EXPERT] in the short field — write corrected_text and use decision=edit" };
  }
  const answer = [short, plain].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (PLACEHOLDER.test(answer)) return { ok: false as const, reason: "composed answer contains a placeholder" };
  return { ok: true as const, answer };
}

type EntryBlock = {
  title: string;
  body: string[];
};

/** Split terminology.md into ## blocks so a re-review replaces, never duplicates. */
export function splitBlocks(raw: string): { front: string; blocks: EntryBlock[] } {
  /* A Windows checkout hands this CRLF text. Normalise first, so the delimiter
   * match and the `## ` split below see the endings they were written for. */
  const markdown = normalizeLineEndings(raw);
  const match = markdown.match(/^---\n[\s\S]*?\n---\n/);
  const front = match?.[0] ?? "";
  const rest = markdown.slice(front.length);
  const parts = rest.split(/\n## /).filter((p) => p.trim());
  const blocks = parts.map((p) => {
    const lines = p.split("\n");
    return { title: lines[0]!.trim(), body: lines.slice(1) };
  });
  return { front, blocks };
}

function renderBlock(
  topic: string,
  answer: string,
  draft: TopicDraft | undefined,
  meta: { reviewer: string; date: string; source: string; bn: string; ar: string },
): string {
  const keywords = new Set<string>([topic.toLowerCase()]);
  if (draft) {
    for (const k of draft.relatedTerms.text.split(",")) {
      const t = k.trim().toLowerCase();
      if (t && t !== NEEDS_EXPERT.toLowerCase()) keywords.add(t);
    }
  }
  const sample = draft?.exampleSentence.text && draft.exampleSentence.source.startsWith("bank:")
    ? draft.exampleSentence.text
    : `what is ${topic}`;
  const lines = [
    `## ${titleCase(topic)}`,
    "",
    answer,
    "",
    `- keywords: ${[...keywords].join(", ")}`,
    `- sample questions: ${sample}, what does ${topic} mean, explain ${topic}`,
    "- status: approved",
    `- reviewer: ${meta.reviewer}`,
    `- reviewed_at: ${meta.date}`,
    `- source_note: ${meta.source}`,
  ];
  if (meta.bn) lines.push(`- translation_bn: ${meta.bn}`);
  if (meta.ar) lines.push(`- translation_ar: ${meta.ar}`);
  return `${lines.join("\n")}\n`;
}

export function applySheet(
  rows: ImportRow[],
  opts: { reviewer: string; date: string; source: string },
  existing: Map<string, string> = new Map(),
): { results: ImportResult[]; markdown: Map<string, string> } {
  const drafts = new Map(buildDrafts().map((d) => [d.topic.toLowerCase(), d]));
  const written = new Map(existing);
  const results: ImportResult[] = [];

  for (const row of rows) {
    const decision = row.decision.trim().toLowerCase();
    const key = row.topic.trim().toLowerCase();
    if (!decision || decision === "skip") {
      results.push({ topic: row.topic, action: "ignored" });
      continue;
    }
    if (decision === "reject") {
      results.push({ topic: row.topic, action: "rejected" });
      continue;
    }
    if (decision !== "approve" && decision !== "edit") {
      results.push({ topic: row.topic, action: "refused", reason: `unknown decision "${row.decision}"` });
      continue;
    }
    const draft = drafts.get(key);
    const composed = composeAnswer(draft, row.correctedText, decision);
    if (!composed.ok) {
      results.push({ topic: row.topic, action: "refused", reason: composed.reason });
      continue;
    }
    written.set(
      key,
      renderBlock(row.topic, composed.answer, draft, {
        reviewer: opts.reviewer,
        date: opts.date,
        source: opts.source,
        bn: row.translationBn.trim(),
        ar: row.translationAr.trim(),
      }),
    );
    results.push({
      topic: row.topic,
      action: decision === "edit" ? "edited" : "approved",
      answer: composed.answer,
    });
  }
  return { results, markdown: written };
}

const FRONTMATTER = `---
id: terminology
title: Terminology
status: approved
tags: [terminology, glossary, reviewed, medical]
keywords: [terminology, term, definition, meaning, glossary]
last_reviewed: 2026-12-07
---
`;

function main() {
  const args = process.argv.slice(2);
  const files = args.filter((a) => !a.startsWith("--"));
  const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
  const reviewer = flag("reviewer");
  const date = flag("date") ?? new Date().toISOString().slice(0, 10);
  const source = flag("source") ?? "Reviewer-approved terminology (R3 review sheets)";
  const dryRun = args.includes("--dry-run");

  if (files.length === 0 || !reviewer) {
    console.error('usage: npm run review:import -- <sheet.csv> [...] --reviewer="Name" [--date=YYYY-MM-DD] [--dry-run]');
    process.exitCode = 2;
    return;
  }

  /* start from what is already approved in terminology.md */
  const existing = new Map<string, string>();
  if (existsSync(FILE)) {
    for (const b of splitBlocks(readFileSync(FILE, "utf8")).blocks) {
      existing.set(b.title.toLowerCase(), `## ${b.title}\n${b.body.join("\n")}`);
    }
  }

  const rows: ImportRow[] = [];
  let skippedLines = 0;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const parsed = parseCsv(text);
    /* A row with the wrong number of cells is dropped by the CSV reader (a
     * missing trailing column is the common case). Never silently: a reviewer
     * who returns 200 rows must not get 190 imported without being told. */
    /* Count the lines the PARSER will treat as data: skip the header, blank
     * lines, and `#` comments. Comments used to be counted here and dropped
     * there, so every generated sheet reported its own explanation as corrupt
     * rows — which is how a real corrupt row would have gone unnoticed. */
    const lines = text
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
    const dataLines = lines.slice(1);
    if (parsed.length < dataLines.length) {
      skippedLines += dataLines.length - parsed.length;
      console.warn(
        `warning: ${file}: ${dataLines.length - parsed.length} row(s) skipped — wrong number of columns`,
      );
    }
    for (const r of parsed) {
      rows.push({
        topic: (r["topic"] ?? "").trim(),
        decision: r["reviewer_decision"] ?? "",
        correctedText: r["corrected_text"] ?? "",
        translationBn: r["translation_bn"] ?? "",
        translationAr: r["translation_ar"] ?? "",
      });
    }
  }

  const { results, markdown } = applySheet(rows, { reviewer, date, source }, existing);
  const counts = results.reduce<Record<string, number>>((acc, r) => {
    acc[r.action] = (acc[r.action] ?? 0) + 1;
    return acc;
  }, {});

  console.log(`rows read      : ${results.length}${skippedLines ? ` (${skippedLines} skipped: wrong column count)` : ""}`);
  for (const k of ["approved", "edited", "rejected", "ignored", "refused"]) {
    if (counts[k]) console.log(`  ${k.padEnd(9)} ${counts[k]}`);
  }
  const refused = results.filter((r) => r.action === "refused");
  if (refused.length > 0) {
    console.log("\nrefused rows (not written):");
    for (const r of refused) console.log(`  ${r.topic.padEnd(34)} ${r.reason}`);
  }
  if (dryRun) {
    console.log("\n--dry-run: nothing written");
    return;
  }

  mkdirSync(path.dirname(LOG), { recursive: true });
  if (markdown.size > 0) {
    const body = [...markdown.values()].join("\n");
    writeFileSync(FILE, `${FRONTMATTER}\n${body}`);
  }
  appendFileSync(
    LOG,
    `${results
      .map((r) => JSON.stringify({ at: new Date().toISOString(), reviewer, date, ...r }))
      .join("\n")}\n`,
  );
  if (counts["rejected"]) {
    const rejectedRows = results.filter((r) => r.action === "rejected").map((r) => r.topic);
    const header = existsSync(REJECTED) ? "" : "topic,rejected_by,date\n";
    appendFileSync(
      REJECTED,
      `${header}${rejectedRows.map((t) => `${t},"${reviewer}",${date}`).join("\n")}\n`,
    );
  }
  resetKnowledgeCache();
  const kb = getKnowledgeOrThrow();
  console.log(
    `\nknowledge/terminology.md: ${markdown.size} entries · served total ${kb.entries.length} approved of ${kb.all.length} parsed`,
  );
}

if (process.argv[1]?.endsWith("review-import.ts")) main();
