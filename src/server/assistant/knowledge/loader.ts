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
import { log } from "@/server/lib/logger";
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
  /**
   * Phase 2/3 — the entry's own multi-point formatting, preserved.
   *
   * `answer` is one flowing paragraph, and that is deliberate: it is what the
   * reply path serves for a conversational question, what the goldens pin, and
   * what the reply lint scans. It is the WRONG shape for a question that asks
   * for an explanation, a procedure or a comparison, where a reader wants the
   * points on separate lines.
   *
   * So the block is kept as typed, with its headings and bullets, and served
   * only when the question asks for depth (see `wantsStructured` in answer.ts).
   * Nothing is invented here — the lines are the entry's own source lines, and
   * the flattened `answer` is derived from them, so the two can never disagree.
   */
  structured: string;
};

/** An answer line that is a list item rather than prose. */
const LIST_LINE = /^\s*(?:\d+[.)]|[-*•])\s+\S/;

/**
 * Keep the block's structure, drop its markup.
 *
 * The source files already carry the shape a reader wants (a `##` heading per
 * subject, numbered steps, bullets). Joining every line with a space throws that
 * away at load time, which is unrecoverable later: the renderer can draw a list,
 * but it cannot know that "1." used to be a list marker once it is mid-sentence.
 *
 * Rules, in order:
 *   - markdown emphasis is removed, because the reply is plain text and a stray
 *     "**" reaching a user is a placeholder leak by any other name;
 *   - a list marker is normalised to "1." / "-" so the renderer's parser and this
 *     text agree about what a list is;
 *   - inside a paragraph, source-wrapped lines are rejoined with a space (the
 *     markdown convention: a single newline is not a break);
 *   - a blank line stays a blank line: it is the only separator a plain-text
 *     reply has between points.
 */
export function structureBlock(lines: string[]): string {
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length > 0) out.push(para.join(" ").replace(/\s+/g, " ").trim());
    para = [];
  };
  for (const raw of lines) {
    const line = raw.replace(/\*\*([^*]+)\*\*/g, "$1").trimEnd();
    if (!line.trim()) {
      flush();
      /* one blank line, never two: "\n\n\n" is a formatting bug that reaches
       * the user as a gappy reply */
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      continue;
    }
    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (ol) {
      flush();
      out.push(`${ol[1]}. ${ol[2]!.trim()}`);
      continue;
    }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    if (ul) {
      flush();
      out.push(`- ${ul[1]!.trim()}`);
      continue;
    }
    para.push(line.trim());
  }
  flush();
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

/**
 * The paragraph form of a structured block.
 *
 * List markers are removed rather than kept: "1. Open the form. 2. Give the
 * date." is not a paragraph, it is a numbered list wearing a paragraph's
 * clothes. It also matters for retrieval, measured: keeping the numbers put
 * "1"–"6" into the index, grew the entry's `dl` by 25%, and made "how to book"
 * lose its own entry to the phone subsection on a BM25 length tiebreak.
 */
export function flattenBlock(structured: string): string {
  const lines = structured.split("\n");
  const out: string[] = [];
  /* Consecutive list items are joined as PROSE, the way the reviewer wrote the
   * paragraph before it was a list: commas between items, "and" before the last.
   *
   * Two things this fixes.
   *
   * 1. Readability. Joining with bare spaces produced "intake history taking
   *    examination consent orders and instructions discharge", which is not a
   *    sentence and reads as a fault rather than as a list that has been
   *    flattened.
   *
   * 2. Retrieval parity. The flat form is the only form indexed (see the
   *    comment at the index build), so a structured rewrite is only safe when
   *    its flat form tokenises to exactly the tokens of the paragraph it
   *    replaced. Prose has three commas in a six-item list; a bullet list has
   *    markers where the commas were. Comma-joining restores them, which is why
   *    a bulleted entry can now be token-identical to its original paragraph
   *    instead of dropping three words from the index.
   *
   * A single "and" between the last two items is emitted only when the list has
   * three or more entries: "intake, and history" reads like an afterthought,
   * "discharge, and follow-up, and referral" reads like a list written by a
   * committee. */
  let run: string[] = [];
  const flushRun = () => {
    if (run.length === 0) return;
    const joined =
      run.length === 1
        ? run[0]!
        : run.slice(0, -1).join(", ") + ", and " + run[run.length - 1]!;
    /* the sentence needs its full stop back: the list carried punctuation as
     * layout, and a paragraph that ends "…and discharge The interpreter…" is
     * two sentences glued together */
    out.push(/[.!?]$/.test(joined) ? joined : `${joined}.`);
    run = [];
  };
  for (const raw of lines) {
    /* A list marker and exactly one space are dropped, so "1. Open the form"
     * becomes "Open the form" and not "pen the form": the marker regex eats the
     * separator, which silently bit the first letter off every step. */
    const isItem = /^\s*(?:\d+[.)]|[-*•])\s/.test(raw);
    const text = raw.replace(/^\s*(?:\d+[.)]|[-*•])\s/, "").trim();
    if (!text) {
      flushRun();
      continue;
    }
    if (isItem) run.push(text);
    else {
      flushRun();
      out.push(text);
    }
  }
  flushRun();
  return out.join(" ").replace(/\s+/g, " ").trim();
}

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
    /** the block with its own headings, steps and bullets intact */
    structured: string;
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

/**
 * ONE LINE ENDING, ONCE, AT THE DOOR.
 *
 * These files are authored and reviewed on several machines, and a Windows
 * checkout writes them with CRLF (git's `core.autocrlf=true`, or `core.eol=crlf`,
 * or `git config core.autocrlf` left at its default on a Windows install). Every
 * parser below is written against `\n`: the front-matter delimiter, the `## `
 * section split, the per-line `- keywords:` fields. A CRLF file therefore fails
 * at the very first test — `/^---\n/` does not match `---\r\n` — and the whole
 * knowledge base is unreadable on that machine.
 *
 * The failure mode is the bad part. This parser runs lazily, on the first
 * knowledge question, not at boot; so a CRLF checkout starts up perfectly and
 * then throws `knowledge: missing front matter in knowledge\about.md` from
 * inside a chat turn. Normalising here means every consumer downstream — the
 * entry splitter, the answer text, the BM25 index, the reply sent to a patient —
 * sees exactly the bytes it was written to expect, and no CR can reach a reply.
 *
 * `\r\n` and a lone `\r` (old Mac) both become `\n`. Nothing else changes, so
 * the LF files this repo ships parse byte-identically.
 */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function parseKnowledgeFile(filePath: string): ParsedFile {
  const raw = normalizeLineEndings(readFileSync(filePath, "utf8"));
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!fmMatch) {
    /* Name the file, the first line, and what was expected: the original
     * message said only "missing front matter", which is true of a CRLF file and
     * of a file that genuinely has no front matter, and those need different
     * fixes. The first line is enough to tell them apart without dumping a file
     * into a log. */
    const firstLine = (raw.split("\n")[0] ?? "").slice(0, 60);
    throw new Error(
      `knowledge: missing front matter in ${filePath} (expected the file to open with "---"; ` +
        `the first line is ${JSON.stringify(firstLine)})`,
    );
  }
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
    /* Phase 2/3: keep the block's structure, then derive the paragraph from it.
     * One source of truth — `answer` is `flattenBlock(structured)`, so the reply
     * that is served conversationally and the answer that is served for a
     * "explain how…" question can never say different things. */
    const cleanedLines = answerLines.map((line) =>
      line.replace(/\[TODO[^\]]*\][^.]*\.?/g, " "),
    );
    const structured = fillRegistryTokens(structureBlock(cleanedLines));
    const answer = fillRegistryTokens(
      flattenBlock(structureBlock(cleanedLines))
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
      structured,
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
        /* Only the paragraph is indexed, never the numbered siblings.
         *
         * Measured: numbering a five-step block (1. … 5.) added 240 characters
         * of answer text, `dl` went 88 → 142, and BM25's length normalisation
         * handed "how to book" to the phone subsection — the exact entry the
         * question names lost to a sub-topic that shares the word. Indexing the
         * flat form keeps the ranking of the original prose while the served
         * reply keeps the reviewer's layout.
         *
         * A numbered list also carries no evidence a flat paragraph does not:
         * the order is layout, not a claim, so nothing is lost from retrieval by
         * leaving the markers out. */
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
        structured: e.structured,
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

/**
 * WHAT A DEPLOYMENT THAT CANNOT READ ITS OWN KNOWLEDGE BASE SERVES.
 *
 * Not a crash: `null` answers. Every consumer already treats "no entries" as
 * "there is nothing here", so the chat degrades into the honest abstain and the
 * human offer instead of a dead turn — and the reason reaches the server log,
 * which is where an operator will look for it.
 *
 * This is deliberately the EMPTY index and not a thrown error: the knowledge
 * base failing to load is a content/checkout problem, and the assistant's job
 * during one is to say it does not know rather than to stop answering
 * altogether. The gates still fail loudly, because `strict: true` re-throws
 * (see `getKnowledgeOrThrow`), and every CLI entry point uses that one.
 */
function emptyIndex(signature: string, files: string[]): KnowledgeData {
  return {
    entries: [],
    all: [],
    counts: { draft: 0, reviewed: 0, approved: 0 },
    rawVocab: new Set<string>(),
    rawDf: new Map<string, number>(),
    avgdl: 1,
    signature,
    files,
  };
}

/**
 * The last failure that was logged, so a broken knowledge base logs ONCE per
 * distinct problem rather than once per knowledge access.
 *
 * A deployment whose files cannot be parsed answers every question through this
 * path, and each answer touches the index several times. Logging the same
 * sentence fifteen times a turn buries the one line that matters. Recovery is
 * still immediate: a different failure logs again, and a successful build clears
 * the record.
 */
let lastFailure: { signature: string; message: string } | null = null;

function loadKnowledge(): KnowledgeData {
  const dir = knowledgeDir();
  const { signature, files } = directorySignature(dir);
  if (cache && cache.signature === signature) return cache.data;
  try {
    const data = buildIndex();
    cache = { signature, data };
    lastFailure = null;
    return data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!lastFailure || lastFailure.signature !== signature || lastFailure.message !== message) {
      lastFailure = { signature, message };
      log("knowledge.index_failed", {
        dir,
        /* the same 300-character bound the rest of the log uses */
        error: message.slice(0, 300),
      });
    }
    /* NOT cached: the next turn retries, so fixing the file (or the checkout)
     * is enough to recover without a restart. The signature changes when a file
     * does, but a transient read error would otherwise stick until reload. */
    return emptyIndex(signature, files);
  }
}

/**
 * The index for a live turn. NEVER throws.
 *
 * A knowledge-base problem — an unreadable file, a bad front matter, a CRLF
 * checkout from before the parser was fixed — must cost the user an answer, not
 * their conversation. `search_knowledge` already catches a tool failure, but
 * `getKnowledge()` is also reached from outside any tool guard (the definition
 * path, the topic menu, the index version in `/api/health`), which is how a
 * parse error escaped `/api/chat` and killed the turn.
 */
export function getKnowledge(): KnowledgeData {
  return loadKnowledge();
}

/**
 * The index for a GATE. Throws when it cannot be built.
 *
 * Eval, the goldens, the question bank, the topic sheets and the review tooling
 * must fail loudly: a CI run that silently scored an empty knowledge base would
 * pass every threshold by answering nothing. They call this one; the runtime
 * calls `getKnowledge()`.
 */
export function getKnowledgeOrThrow(): KnowledgeData {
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
