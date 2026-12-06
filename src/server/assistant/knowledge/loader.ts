/**
 * Knowledge base loader (Phase 2, tasks 1/2/5).
 *
 * Reads knowledge/*.md (front matter + `##` entry sections) and builds the
 * weighted term space used by the retriever. Auto re-indexes whenever the
 * files on disk change (mtime+size signature checked on every access).
 *
 * File format:
 * ---
 * id: how-to-book
 * title: How to Book
 * tags: [booking, phone]
 * keywords: [book, booking]
 * last_reviewed: 2026-12-05
 * ---
 * ## Entry title
 * Answer paragraph (1-4 sentences, shown to the user).
 * - keywords: a, b, c
 * - sample questions: q1, q2
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { onRequestCount, supportedLanguageNames } from "../dialog/languages";
import { canonicalize, tokenizeText } from "./tokenize";

export type KbEntry = {
  id: string;
  fileId: string;
  fileTitle: string;
  title: string;
  answer: string;
  /** front-matter flag: "sample" = placeholder content awaiting owner review */
  status?: string;
  keywords: string[];
  sampleQuestions: string[];
  tags: string[];
  /** canonical stemmed term -> weighted term frequency */
  terms: Map<string, number>;
  /** canonical stems appearing in the entry title (relevance bonus) */
  titleTerms: Set<string>;
  /** weighted document length */
  dl: number;
};

export type KnowledgeData = {
  entries: KbEntry[];
  /** raw (pre-synonym) stems — typo resolution target */
  rawVocab: Set<string>;
  /** raw stem -> number of entries literally containing it (idf basis) */
  rawDf: Map<string, number>;
  avgdl: number;
  signature: string;
  files: string[];
};

function knowledgeDir(): string {
  return path.join(process.cwd(), "knowledge");
}

function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

type FrontMatter = {
  id?: string;
  title?: string;
  /** "sample" marks placeholder content that needs owner review (Phase 3B) */
  status?: string;
  tags?: string[];
  keywords?: string[];
  last_reviewed?: string;
};

type ParsedFile = {
  fileId: string;
  front: FrontMatter;
  entries: Array<{
    title: string;
    answer: string;
    keywords: string[];
    sampleQuestions: string[];
    status?: string;
  }>;
};

/** Parse one knowledge markdown file into front matter + entries. */
export /**
 * Phase 3E (A.4): knowledge text may not hardcode a language list. Markdown
 * uses these tokens and the values come from data/languages.yaml, so the
 * registry stays the single source of truth.
 */
function fillRegistryTokens(text: string): string {
  if (!text.includes("{{")) return text;
  const supported = supportedLanguageNames();
  const list =
    supported.length <= 1
      ? supported.join("")
      : `${supported.slice(0, -1).join(", ")} and ${supported[supported.length - 1]}`;
  return text
    .replace(/\{\{\s*supported_languages\s*\}\}/g, list)
    .replace(/\{\{\s*on_request_count\s*\}\}/g, String(onRequestCount()));
}

export function parseKnowledgeFile(filePath: string): ParsedFile {
  const raw = readFileSync(filePath, "utf8");
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!fmMatch) throw new Error(`knowledge: missing front matter in ${filePath}`);
  const front = parse(fmMatch[1]!) as FrontMatter;
  if (!front?.id || !front.title) {
    throw new Error(`knowledge: front matter needs id and title in ${filePath}`);
  }
  const body = raw.slice(fmMatch[0].length);
  const sections = body.split(/\n## /).filter((s) => s.trim());
  if (sections.length === 0) {
    throw new Error(`knowledge: no ## entries in ${filePath}`);
  }
  const entries = sections.map((section) => {
    const lines = section.split("\n");
    const title = lines[0]!.trim();
    const status = front.status;
    let answerLines: string[] = [];
    let keywords: string[] = [];
    let sampleQuestions: string[] = [];
    let mode: "answer" | "keywords" | "questions" = "answer";
    for (const line of lines.slice(1)) {
      const kw = line.match(/^-\s*keywords:\s*(.*)$/i);
      const sq = line.match(/^-\s*sample questions:\s*(.*)$/i);
      if (kw) {
        mode = "keywords";
        keywords = kw[1]!.split(",").map((s) => s.trim()).filter(Boolean);
        continue;
      }
      if (sq) {
        mode = "questions";
        sampleQuestions = sq[1]!.split(",").map((s) => s.trim()).filter(Boolean);
        continue;
      }
      // Phase 3E (F.4): a line that opens with [TODO is an editorial note,
      // not something to say to a user — it never reaches a reply.
      if (mode === "answer" && !/^\s*\[TODO/i.test(line)) answerLines.push(line);
    }
    // Phase 3E (F.4): [TODO …] editorial notes are stripped from answers —
    // a placeholder must never reach a user. They stay in the file so the
    // owner can find them.
    const answer = fillRegistryTokens(
      answerLines
        .join(" ")
        .replace(/\s+/g, " ")
        .replace(/\[TODO[^\]]*\][^.]*\.?/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (!answer) throw new Error(`knowledge: entry "${title}" has no answer in ${filePath}`);
    if (keywords.length === 0 || sampleQuestions.length === 0) {
      throw new Error(`knowledge: entry "${title}" needs keywords and sample questions in ${filePath}`);
    }
    return { title, answer, keywords, sampleQuestions, status };
  });
  return { fileId: front.id, front, entries };
}

function directorySignature(dir: string): { signature: string; files: string[] } {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  const parts: string[] = [];
  for (const f of files) {
    const st = statSync(path.join(dir, f));
    parts.push(`${f}:${st.mtimeMs}:${st.size}`);
  }
  try {
    const st = statSync(path.join(dir, "synonyms.yaml"));
    parts.push(`synonyms.yaml:${st.mtimeMs}:${st.size}`);
  } catch {
    parts.push("synonyms.yaml:missing");
  }
  return { signature: parts.join("|"), files };
}

let cache: { signature: string; data: KnowledgeData } | null = null;

/** Test hook: drop the cache so file changes are picked up immediately. */
export function resetKnowledgeCache(): void {
  cache = null;
}

function buildIndex(): KnowledgeData {
  const dir = knowledgeDir();
  const { signature, files } = directorySignature(dir);
  const entries: KbEntry[] = [];
  const rawVocab = new Set<string>();
  const rawDf = new Map<string, number>();

  for (const file of files) {
    const parsed = parseKnowledgeFile(path.join(dir, file));
    const fileTitle = parsed.front.title!;
    const tags = parsed.front.tags ?? [];
    const fileKeywords = parsed.front.keywords ?? [];
    for (const e of parsed.entries) {
      const id = `${parsed.fileId}#${slug(e.title)}`;
      // field weights: title x3, tags/keywords x2, sample questions x2, body x1
      const weighted: string[] = [
        ...repeat(tokenizeText(fileTitle), 3),
        ...repeat(tokenizeText(e.title), 3),
        ...repeat(tags.flatMap((t) => tokenizeText(t)), 2),
        ...repeat(fileKeywords.flatMap((t) => tokenizeText(t)), 2),
        ...repeat(e.keywords.flatMap((t) => tokenizeText(t)), 2),
        ...repeat(e.sampleQuestions.flatMap((t) => tokenizeText(t)), 2),
        ...tokenizeText(e.answer),
      ];
      const rawSeen = new Set<string>();
      for (const t of weighted) {
        rawVocab.add(t);
        rawSeen.add(t);
      }
      for (const t of rawSeen) rawDf.set(t, (rawDf.get(t) ?? 0) + 1);
      const canon = canonicalize(weighted);
      const terms = new Map<string, number>();
      for (const t of canon) terms.set(t, (terms.get(t) ?? 0) + 1);
      const titleTerms = new Set(
        canonicalize(tokenizeText(e.title)),
      );
      entries.push({
        id,
        fileId: parsed.fileId,
        fileTitle,
        title: e.title,
        answer: e.answer,
        ...(e.status ? { status: e.status } : {}),
        keywords: e.keywords,
        sampleQuestions: e.sampleQuestions,
        tags,
        terms,
        titleTerms,
        dl: canon.length,
      });
    }
  }

  const avgdl = entries.length
    ? entries.reduce((sum, e) => sum + e.dl, 0) / entries.length
    : 1;

  return { entries, rawVocab, rawDf, avgdl, signature, files };
}

function repeat(tokens: string[], times: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < times; i++) out.push(...tokens);
  return out;
}

/** Load (or re-index if files changed on disk). */
export function getKnowledge(): KnowledgeData {
  const dir = knowledgeDir();
  const { signature } = directorySignature(dir);
  if (cache && cache.signature === signature) return cache.data;
  const data = buildIndex();
  cache = { signature, data };
  return data;
}

/**
 * Entries whose file carries `status: sample` in front matter (Phase 3B).
 * The (SAMPLE) marker lives ONLY here + the health endpoint — never in
 * user-visible replies.
 */
export function sampleReview(): {
  count: number;
  files: string[];
  message: string;
} {
  const { entries } = getKnowledge();
  const sampleEntries = entries.filter((e) => e.status === "sample");
  const files = [...new Set(sampleEntries.map((e) => e.fileId))].sort();
  return {
    count: sampleEntries.length,
    files,
    message:
      sampleEntries.length > 0
        ? `${sampleEntries.length} sample entries need owner review`
        : "no sample entries pending review",
  };
}
