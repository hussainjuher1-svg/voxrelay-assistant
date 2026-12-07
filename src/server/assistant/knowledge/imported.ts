/**
 * source_quoted entries — imported, verbatim, never rewritten.
 *
 * Level 2 of the knowledge ladder: expert-approved (knowledge/*.md) wins, then
 * this, then nothing. A quoted entry is served only as:
 *
 *   <the source's own words>
 *
 *   From <source>. General information, not medical advice.
 *   <url>
 *
 * There is no path here that paraphrases, merges, summarises or translates.
 * Dosing and treatment questions never reach this module — they are refused
 * before retrieval.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
/** The import format lives with the importer; only the types are needed here. */
export type QuotedEntry = {
  id: string;
  term: string;
  synonyms: string[];
  text: string;
  display: string;
  source: string;
  sourceUrl: string;
  licence: string;
  attribution: string;
  retrievedAt: string;
  level: "source_quoted";
  needsReview: boolean;
  reviewNote?: string;
};
type ImportFile = {
  source: string;
  licence: string;
  attribution: string;
  retrievedAt: string;
  generatedBy: string;
  entries: QuotedEntry[];
};

export type QuotedIndex = {
  entries: QuotedEntry[];
  /** normalised term/synonym → entry index */
  terms: Map<string, number>;
  needsReview: number;
  signature: string;
};

function norm(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function defaultDir(): string {
  return path.join(process.cwd(), "knowledge", "imported");
}

let cache: { signature: string; index: QuotedIndex } | null = null;

function signatureOf(dir: string): string {
  if (!existsSync(dir)) return "missing";
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const s = statSync(path.join(dir, f));
      return `${f}:${s.size}:${s.mtimeMs}`;
    })
    .sort()
    .join("|");
}

export function loadQuoted(dir = defaultDir()): QuotedIndex {
  const signature = signatureOf(dir);
  if (cache && cache.signature === signature && cache.index.terms.size >= 0) {
    /* the cache key covers the files; an empty index is a valid state */
    if (cache.signature === signature) return cache.index;
  }
  const entries: QuotedEntry[] = [];
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      let parsed: ImportFile;
      try {
        parsed = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as ImportFile;
      } catch {
        continue; // a broken import is not an entry
      }
      for (const e of parsed.entries ?? []) {
        if (e.level !== "source_quoted") continue;
        entries.push(e);
      }
    }
  }
  const terms = new Map<string, number>();
  entries.forEach((e, i) => {
    for (const t of [e.term, ...e.synonyms]) {
      const key = norm(t);
      if (key && !terms.has(key)) terms.set(key, i);
    }
  });
  const index: QuotedIndex = {
    entries,
    terms,
    needsReview: entries.filter((e) => e.needsReview).length,
    signature,
  };
  cache = { signature, index };
  return index;
}

/** Damerau–Levenshtein distance, capped: a typo is 1-2 edits, not a rewrite. */
export function editDistance(a: string, b: string, cap = 3): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const m = a.length;
  const n = b.length;
  let prev2: number[] = [];
  let prev: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2]! + 1); // transposition
      }
      cur[j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > cap) return cap + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[n]!;
}

export type SpellRepair = {
  /** the canonical term when there is exactly one clear winner */
  term: string | null;
  /** two close candidates — ask instead of choosing */
  candidates: string[];
  /** the word the user typed that is not a known term */
  typed: string | null;
};

/**
 * Repair a misspelt term against the imported vocabulary.
 *
 * Confident single match → the term (and the reply echoes it).
 * Two equally good matches → both, and the reply asks.
 * Nothing close → null, and the caller says honestly that the term is unknown.
 */
export function repairTerm(query: string, index: QuotedIndex = loadQuoted()): SpellRepair {
  const words = norm(query)
    .split(" ")
    .filter((w) => w.length >= 4);
  let best: { term: string; distance: number; typed: string } | null = null;
  const tied = new Set<string>();
  for (const typed of words) {
    for (const [term, idx] of index.terms) {
      /* only the head word of a multi-word term is compared: "high blood
       * pressure" is matched by "hi blood pressure" on "pressure" too */
      const target = term.split(" ")[0]!;
      if (target.length < 4) continue;
      if (target === typed) continue;
      const d = editDistance(typed, target);
      if (d > 2) continue;
      const canonical = index.entries[idx]!.term;
      if (!best || d < best.distance) {
        best = { term: canonical, distance: d, typed };
        tied.clear();
        tied.add(canonical);
      } else if (d === best.distance) {
        tied.add(canonical);
      }
    }
  }
  if (tied.size > 1) return { term: null, candidates: [...tied].slice(0, 3), typed: best?.typed ?? null };
  if (best) return { term: best.term, candidates: [], typed: best.typed };
  return { term: null, candidates: [], typed: null };
}

/** Does the query name an imported term (exactly or by synonym)? */
export function matchQuoted(
  query: string,
  index: QuotedIndex = loadQuoted(),
): QuotedEntry | null {
  const q = norm(query);
  if (!q) return null;
  /* longest term first, so "high blood pressure" beats "pressure" */
  const hits = [...index.terms.entries()]
    .filter(([term]) => new RegExp(`(^|\\s)${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`).test(q))
    .sort((a, b) => b[0].length - a[0].length);
  if (hits.length === 0) return null;
  return index.entries[hits[0]![1]]!;
}

/** The only shape a quoted entry may be served in. */
export function quoteReply(
  entry: QuotedEntry,
  opts: { repairedFrom?: string | null } = {},
): string {
  const note = opts.repairedFrom ? `(showing results for ${entry.term})\n\n` : "";
  const body = entry.display || entry.text;
  return `${note}${body}\n\nFrom ${entry.source}. General information, not medical advice.\n${entry.sourceUrl}`;
}

/** Counts for /api/health and the reports — never content. */
export function quotedStatus(index: QuotedIndex = loadQuoted()): {
  entries: number;
  needsReview: number;
  sources: string[];
} {
  return {
    entries: index.entries.length,
    needsReview: index.needsReview,
    sources: [...new Set(index.entries.map((e) => e.source))].sort(),
  };
}
