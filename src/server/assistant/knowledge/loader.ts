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

/** R3: the only three states an entry may be in. */
export type EntryStatus = "draft" | "reviewed" | "approved";

export const ENTRY_STATUSES: readonly EntryStatus[] = ["draft", "reviewed", "approved"];

export type KbEntry = {
  id: string;
  fileId: string;
  fileTitle: string;
  title: string;
  answer: string;
  /** R3: draft and reviewed entries are never served — only approved ones are. */
  status: EntryStatus;
  /** R3: who signed the entry off (person or, for the pre-R3 baseline, a marker). */
  reviewer: string | null;
  /** R3: ISO date of that sign-off. */
  reviewedAt: string | null;
  /** R3: where the content came from — cited on the review sheet, never in a reply. */
  sourceNote: string | null;
  /** R3: reviewer-supplied translations. Stored, never served (R4 owns delivery). */
  translations: { bn: string | null; ar: string | null };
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
  /** entries the runtime may serve: status === "approved" */
  entries: KbEntry[];
  /** every parsed entry, whatever its status (debug + /api/health only) */
  all: KbEntry[];
  counts: Record<EntryStatus, number>;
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
  /**
   * File-level default. R3 introduced per-entry meta lines; a file may still
   * set `status: sample` (the pre-R3 marker), which is read as `draft` — an
   * unreviewed entry is a draft, never an approved one.
   */
  status?: string;
  tags?: string[];
  keywords?: string[];
  last_reviewed?: string;
};

/** Map the pre-R3 vocabulary onto the R3 states (never the other way round). */
function normalizeStatus(raw: string | undefined, where: string): EntryStatus {
  if (!raw) return "draft";
  const v = raw.trim().toLowerCase();
  if (v === "sample") return "draft";
  if ((ENTRY_STATUSES as readonly string[]).includes(v)) return v as EntryStatus;
  throw new Error(`knowledge: unknown status "${raw}" in ${where}`);
}

type ParsedFile = {
  fileId: string;
  front: FrontMatter;
  entries: Array<{
    title: string;
    answer: string;
    keywords: string[];
    sampleQuestions: string[];
    status: EntryStatus;
    reviewer: string | null;
    reviewedAt: string | null;
    sourceNote: string | null;
    translations: { bn: string | null; ar: string | null };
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
    let answerLines: string[] = [];
    let keywords: string[] = [];
    let sampleQuestions: string[] = [];
    let statusRaw: string | undefined;
    let reviewer: string | null = null;
    let reviewedAt: string | null = null;
    let sourceNote: string | null = null;
    let translationBn: string | null = null;
    let translationAr: string | null = null;
    let mode: "answer" | "keywords" | "questions" | "meta" = "answer";
    for (const line of lines.slice(1)) {
      const kw = line.match(/^-\s*keywords:\s*(.*)$/i);
      const sq = line.match(/^-\s*sample questions:\s*(.*)$/i);
      /* R3 meta lines: one per line so a diff is readable by a reviewer. */
      const st = line.match(/^-\s*status:\s*(.*)$/i);
      const rv = line.match(/^-\s*reviewer:\s*(.*)$/i);
      const ra = line.match(/^-\s*reviewed_at:\s*(.*)$/i);
      const sn = line.match(/^-\s*source_note:\s*(.*)$/i);
      const tb = line.match(/^-\s*translation_bn:\s*(.*)$/i);
      const ta = line.match(/^-\s*translation_ar:\s*(.*)$/i);
      if (st) {
        mode = "meta";
        statusRaw = st[1]!.trim();
        continue;
      }
      if (rv) {
        mode = "meta";
        reviewer = rv[1]!.trim() || null;
        continue;
      }
      if (ra) {
        mode = "meta";
        reviewedAt = ra[1]!.trim() || null;
        continue;
      }
      if (sn) {
        mode = "meta";
        sourceNote = sn[1]!.trim() || null;
        continue;
      }
      if (tb) {
        mode = "meta";
        translationBn = tb[1]!.trim() || null;
        continue;
      }
      if (ta) {
        mode = "meta";
        translationAr = ta[1]!.trim() || null;
        continue;
      }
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
    /* R3: an entry's own status wins over the file default. */
    const status = normalizeStatus(statusRaw ?? front.status, `${filePath} :: ${title}`);
    /* R3 rule: nothing reaches a user without a named reviewer, a date and a
     * source note. A half-filled approval is a configuration error, not a
     * warning — it fails the build instead of leaking unreviewed content. */
    if (status === "approved") {
      const missing = [
        reviewer ? null : "reviewer",
        reviewedAt ? null : "reviewed_at",
        sourceNote ? null : "source_note",
      ].filter(Boolean);
      if (missing.length > 0) {
        throw new Error(
          `knowledge: approved entry "${title}" in ${filePath} is missing ${missing.join(", ")}`,
        );
      }
    }
    if (reviewer === "[NEEDS EXPERT]") reviewer = null;
    return {
      title,
      answer,
      keywords,
      sampleQuestions,
      status,
      reviewer,
      reviewedAt,
      sourceNote,
      translations: { bn: translationBn, ar: translationAr },
    };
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
  const all: KbEntry[] = [];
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
      all.push({
        id,
        fileId: parsed.fileId,
        fileTitle,
        title: e.title,
        answer: e.answer,
        status: e.status,
        reviewer: e.reviewer,
        reviewedAt: e.reviewedAt,
        sourceNote: e.sourceNote,
        translations: e.translations,
        keywords: e.keywords,
        sampleQuestions: e.sampleQuestions,
        tags,
        terms,
        titleTerms,
        dl: canon.length,
      });
    }
  }

  /* R3: the retriever only ever sees approved entries; everything else is
   * reachable through `all` (debug + /api/health counts), never through a reply. */
  const entries = all.filter((e) => e.status === "approved");
  const counts: Record<EntryStatus, number> = { draft: 0, reviewed: 0, approved: 0 };
  for (const e of all) counts[e.status] += 1;

  const avgdl = entries.length
    ? entries.reduce((sum, e) => sum + e.dl, 0) / entries.length
    : 1;

  return { entries, all, counts, rawVocab, rawDf, avgdl, signature, files };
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
 * R3 review state. Counts, never content: this is what /api/health and the
 * debug panel report, and it is the only place a draft is visible at all.
 */
export const sampleReview = reviewStatus;

export function reviewStatus(): {
  entries: number;
  draft: number;
  reviewed: number;
  approved: number;
  /** approved entries whose reviewer is the pre-R3 bootstrap marker */
  approvedByBootstrap: number;
  /** drafting / review folders that exist on disk */
  pendingReviewSheets: number;
  files: string[];
  message: string;
} {
  const { all, counts, files } = getKnowledge();
  const bootstrap = all.filter(
    (e) => e.status === "approved" && (e.reviewer ?? "").startsWith("bootstrap:"),
  ).length;
  const draftFiles = [...new Set(all.filter((e) => e.status !== "approved").map((e) => e.fileId))].sort();
  const pending = counts.draft + counts.reviewed;
  return {
    entries: all.length,
    draft: counts.draft,
    reviewed: counts.reviewed,
    approved: counts.approved,
    approvedByBootstrap: bootstrap,
    pendingReviewSheets: pending,
    files: [...new Set(files)].sort().map((f) => f.replace(/\.md$/, "")),
    message:
      pending > 0
        ? `${pending} entries await review (${counts.draft} draft, ${counts.reviewed} reviewed)`
        : `${counts.approved} approved entries, nothing pending review`,
  };
}
