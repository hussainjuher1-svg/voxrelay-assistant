/**
 * R9 §4 — review sheets for the topics that have no content yet.
 *
 *   tsx scripts/export-topic-sheets.ts          # writes knowledge/review-sheets/r9/
 *   tsx scripts/export-topic-sheets.ts --check  # exits 1 if a sheet is stale
 *
 * One CSV per group, columns:
 *   topic, outline, draft, reviewer, decision, corrected_text
 *
 * The rules this file exists to respect:
 *
 *   - Everything is labelled draft. Nothing here is served by the bot.
 *   - `draft` is EMPTY unless the repository already contains text about the
 *     topic. The script never writes an interpretive sentence of its own: an
 *     outline is a list of headings (structure), which anyone can review; the
 *     prose is the expert's job.
 *   - Where the repo does have sentences (a knowledge entry that touches the
 *     topic, or the question bank's expected_behavior), they are copied in
 *     verbatim with their source id, so the reviewer is correcting real text
 *     rather than starting from nothing.
 *   - A topic is served only after `reviewer` and `decision: approved` plus a
 *     date are filled in — that gate lives in the loader, not here.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { topicsWithoutContent, type Topic } from "../src/server/assistant/topics/registry";
import { getKnowledgeOrThrow } from "../src/server/assistant/knowledge/loader";

const OUT_DIR = () => path.join(process.cwd(), "knowledge", "review-sheets", "r9");

const COLUMNS = [
  "topic",
  "outline",
  "draft",
  "reviewer",
  "decision",
  "corrected_text",
] as const;

function csvCell(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/* ---------------------------------------------------------------- */
/* outlines — headings only, no claims                              */
/* ---------------------------------------------------------------- */

const OUTLINES: Record<string, string[]> = {
  "core-skills": [
    "What it is",
    "Why it matters in a session",
    "How to practise it",
    "Common mistakes",
    "When to stop and check",
  ],
  modes: ["What it is", "What it looks like in practice", "What it is not"],
  "medical-terminology": [
    "What it is",
    "Where interpreters meet it",
    "How to prepare",
    "Common confusions",
    "When to ask the speaker",
  ],
  ethics: ["What it is", "What it requires", "Where it gets hard", "What to do"],
  "hard-moments": [
    "What it is",
    "Why it happens",
    "What to do in the moment",
    "What to do afterwards",
  ],
  preparation: ["What it covers", "Before the session", "At the start", "What to bring"],
  culture: ["What it is", "How it shows up", "What to do"],
  wellbeing: ["What it is", "Warning signs", "What helps", "Where to get support"],
  voxrelay: ["What it is", "How it works", "What to do"],
};

function outlineFor(topic: Topic): string[] {
  const base = OUTLINES[topic.group] ?? ["What it is", "What to do"];
  /* 3-6 headings, never more */
  return base.slice(0, Math.max(3, Math.min(6, base.length)));
}

/* ---------------------------------------------------------------- */
/* draft text — only what the repo already says                     */
/* ---------------------------------------------------------------- */

type ExistingText = { source: string; text: string };

function repoTextFor(topic: Topic): ExistingText[] {
  /* A single shared word is not "text about the topic": "note-taking" must not
   * borrow the consecutive entry just because the keyword list mentions it.
   * A hit needs the topic's own name, or at least two of its keywords. */
  const labelWords = topic.label
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length > 3 && !["and", "for", "the", "with"].includes(w));
  /* words that appear in half the knowledge base are not evidence of a topic */
  const GENERIC = new Set([
    "session",
    "sessions",
    "before",
    "after",
    "booking",
    "bookings",
    "interpreter",
    "interpreters",
    "interpreting",
    "language",
    "languages",
    "speaker",
    "speakers",
    "their",
    "there",
    "about",
    "other",
    "thing",
    "things",
  ]);
  const keywords = topic.keywords
    .flatMap((k) => k.toLowerCase().split(/[^a-z]+/))
    .filter((w) => w.length > 4 && !GENERIC.has(w));
  const hits: ExistingText[] = [];

  for (const entry of getKnowledgeOrThrow().entries) {
    const text = `${entry.answer}`;
    const lower = text.toLowerCase();
    const labelHit = labelWords.length > 0 && labelWords.every((w) => lower.includes(w));
    const keywordHits = new Set(keywords.filter((w) => lower.includes(w))).size;
    if (labelHit || keywordHits >= 2) hits.push({ source: entry.id, text });
  }

  /* the question bank's expected_behavior is approved wording for behaviour,
   * not content — included as context, never as an entry */
  const suiteDir = path.join(process.cwd(), "evals", "suite");
  if (existsSync(suiteDir)) {
    for (const file of readdirSync(suiteDir).filter((f) => f.endsWith(".jsonl"))) {
      for (const line of readFileSync(path.join(suiteDir, file), "utf8").split("\n")) {
        if (!line.trim()) continue;
        let row: { id?: string; turns?: Array<{ user?: string; expect?: unknown }> };
        try {
          row = JSON.parse(line) as typeof row;
        } catch {
          continue;
        }
        for (const turn of row.turns ?? []) {
          const expected = JSON.stringify(turn.expect ?? "");
          const userText = (turn.user ?? "").toLowerCase();
          const relevant =
            (labelWords.length > 0 && labelWords.every((w) => userText.includes(w))) ||
            new Set(keywords.filter((w) => userText.includes(w))).size >= 2;
          if (relevant && expected.length > 10) {
            hits.push({
              source: `evals/suite/${file}:${row.id ?? "?"}`,
              text: `user: ${turn.user ?? ""} | expected: ${expected}`,
            });
          }
        }
      }
    }
  }
  return hits.slice(0, 3);
}

function rowsFor(topics: Topic[]): string[][] {
  return topics.map((t) => {
    const found = repoTextFor(t);
    const draft = found.length
      ? found.map((f) => `[${f.source}] ${f.text}`).join(" || ")
      : "";
    return [
      t.label,
      `DRAFT · ${outlineFor(t).join(" | ")}`,
      draft,
      "", // reviewer — a person's name, never a placeholder
      "draft", // decision: draft | approved | rejected
      "", // corrected_text
    ];
  });
}

function renderSheet(groupLabel: string, topics: Topic[]): string {
  const header = COLUMNS.join(",");
  const meta = `# group: ${groupLabel} · status: DRAFT — not served · generated by scripts/export-topic-sheets.ts`;
  const lines = [meta, header, ...rowsFor(topics).map((r) => r.map(csvCell).join(","))];
  return `${lines.join("\n")}\n`;
}

function main() {
  const check = process.argv.includes("--check");
  const outDir = OUT_DIR();
  const missing = topicsWithoutContent();
  const byGroup = new Map<string, Topic[]>();
  for (const t of missing) {
    const list = byGroup.get(t.group) ?? [];
    list.push(t);
    byGroup.set(t.group, list);
  }

  const files: Array<{ file: string; body: string }> = [];
  for (const [group, topics] of byGroup) {
    const label = topics[0]!.groupLabel;
    const slug = group.replace(/[^a-z0-9-]/gi, "-");
    files.push({ file: `${slug}.csv`, body: renderSheet(label, topics) });
  }
  /* one index so a reviewer can see the whole queue in one page */
  const index = [
    "# R9 — topics with no content, by group",
    "",
    "Everything here is **draft**. The bot does not serve any of it.",
    "A topic goes live only when `reviewer` and a `decision: approved` row with a date exist.",
    "",
    "| group | topics | sheet |",
    "|---|---|---|",
    ...files.map(
      (f) =>
        `| ${byGroup.get(f.file.replace(/\.csv$/, ""))?.[0]?.groupLabel ?? f.file} | ${byGroup
          .get(f.file.replace(/\.csv$/, ""))
          ?.map((t) => t.label)
          .join(", ")} | \`${f.file}\` |`,
    ),
    "",
    `Total: **${missing.length}** topics (${missing.filter((t) => t.status === "draft_only").length} with a review-sheet skeleton, ${missing.filter((t) => t.status === "none").length} with nothing at all).`,
  ].join("\n");

  if (check) {
    let stale = 0;
    for (const f of files) {
      const p = path.join(outDir, f.file);
      if (!existsSync(p) || readFileSync(p, "utf8") !== f.body) {
        console.error(`stale: ${path.relative(process.cwd(), p)}`);
        stale++;
      }
    }
    if (stale > 0) process.exit(1);
    console.log(`sheets OK — ${files.length} files, ${missing.length} topics`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  for (const f of files) writeFileSync(path.join(outDir, f.file), f.body);
  writeFileSync(path.join(outDir, "README.md"), `${index}\n`);
  console.log(
    `wrote ${files.length} sheets + README to ${path.relative(process.cwd(), outDir)} — ${missing.length} topics, all draft`,
  );
}

main();
