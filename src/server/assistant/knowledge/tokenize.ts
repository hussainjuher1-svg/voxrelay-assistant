/**
 * Tokenization for knowledge retrieval (Phase 2, task 3).
 * Pipeline: lowercase -> strip punctuation -> drop stopwords -> light stem
 * -> canonicalize through the synonym map (knowledge/synonyms.yaml).
 * No dependencies beyond the existing `yaml` package.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { bestVocabMatch, editDistance } from "../rules/fuzzy";
import { assistantConfig } from "../config";

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "of", "at", "by", "for",
  "with", "about", "against", "between", "into", "through", "during",
  "before", "after", "above", "below", "to", "from", "up", "down", "in",
  "out", "on", "off", "over", "under", "again", "further", "then", "once",
  "here", "there", "when", "where", "why", "how", "all", "any", "both",
  "each", "few", "more", "most", "other", "some", "such", "no", "nor",
  "not", "only", "own", "same", "so", "than", "too", "very", "can", "will",
  "just", "do", "does", "did", "doing", "i", "you", "he", "she", "it",
  "we", "they", "me", "him", "her", "us", "them", "my", "your", "his",
  "its", "our", "their", "what", "which", "who", "whom", "this", "that",
  "these", "those", "am", "is", "are", "was", "were", "be", "been",
  "being", "have", "has", "had", "having", "s", "t", "don", "now",
  // query filler that matches too broadly for retrieval
  "offer", "provide", "tell",
]);

/**
 * Phase 3E (F.1): question filler that must not count as a content word when
 * deciding whether an entry actually answers the question. Query-side only —
 * the index is built with tokenizeText, so ranking is untouched.
 */
const QUERY_FILLER = new Set([
  "mean", "means", "meaning", "meant", "define", "definition", "word", "term",
  "terms", "difference", "differences", "differnt", "differnce", "different",
  "distinction", "explain", "please",
]);

/** Light stemmer: plurals, -ing, -ed with length guards (deterministic). */
export function stem(token: string): string {
  let w = token;
  if (w.length > 4 && w.endsWith("ies")) {
    w = w.slice(0, -3) + "y";
  } else if (w.length > 3 && /(s|x|z|ch|sh)es$/.test(w)) {
    w = w.slice(0, -2);
  } else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) {
    w = w.slice(0, -1);
  }
  if (w.length >= 6 && w.endsWith("ing")) {
    const stripped = w.slice(0, -3);
    if (stripped.length >= 4) w = undouble(stripped);
  } else if (w.length >= 6 && w.endsWith("ed")) {
    const stripped = w.slice(0, -2);
    if (stripped.length >= 4) w = undouble(stripped);
  }
  return w;
}

/** "stopp" -> "stop", "runn" -> "run"; vowels and ss/ll/zz untouched. */
function undouble(w: string): string {
  if (w.length < 2) return w;
  const last = w[w.length - 1]!;
  const prev = w[w.length - 2]!;
  if (last !== prev) return w;
  if (!"aeiou".includes(last)) {
    if (last === "s" || last === "l" || last === "z") return w;
    return w.slice(0, -1);
  }
  return w;
}

function knowledgeDir(): string {
  return path.join(process.cwd(), "knowledge");
}

function synonymsPath(): string {
  return path.join(knowledgeDir(), "synonyms.yaml");
}

/** Stemmed synonym map: every member -> first member of its group. */
let synCache: { signature: string; map: Map<string, string> } | null = null;

export function getSynonymMap(): Map<string, string> {
  const file = synonymsPath();
  let signature = "missing";
  try {
    const st = statSync(file);
    signature = `${st.mtimeMs}:${st.size}`;
  } catch {
    // no synonyms file -> empty map
  }
  if (synCache && synCache.signature === signature) return synCache.map;

  const map = new Map<string, string>();
  try {
    const doc = parse(readFileSync(file, "utf8")) as { groups?: string[][] };
    for (const group of doc?.groups ?? []) {
      if (!Array.isArray(group) || group.length === 0) continue;
      const canonical = stem(String(group[0]).toLowerCase());
      for (const member of group) {
        map.set(stem(String(member).toLowerCase()), canonical);
      }
    }
  } catch {
    // absent/broken synonyms.yaml -> identity mapping (still functional)
  }
  synCache = { signature, map };
  return map;
}

/** Test hook. */
export function resetSynonymCache(): void {
  synCache = null;
}

/** Lowercase, strip punctuation, split, drop stopwords, stem. */
export function tokenizeText(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!raw) return [];
  return raw
    .split(" ")
    .filter((t) => t && !STOPWORDS.has(t))
    .map((t) => stem(t));
}

/**
 * R10 (§5.1): the query's content words exactly as typed (lowercased, not
 * stemmed, not fuzzy-repaired). Used to decide whether a one-word question is
 * anchored on an entry's own title or keywords — "heart" is not "heard".
 */
export function typedContentWords(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter((t) => Boolean(t) && !STOPWORDS.has(t) && !QUERY_FILLER.has(t));
}

/** Stem (idempotent) then map through the synonym groups (first member wins). */
export function canonicalize(tokens: string[]): string[] {
  const syn = getSynonymMap();
  return tokens.map((s) => {
    const st = stem(s);
    return syn.get(st) ?? st;
  });
}

export type QueryTerm = {
  /** raw (pre-synonym) stem — used for idf, reflects what the user typed */
  raw: string;
  /** canonical index term — used for tf lookup */
  canonical: string;
};

/**
 * Query tokens in canonical index space: exact vocab hits pass through,
 * typos resolve via fuzzy match against the raw vocabulary (pre-synonym),
 * then canonicalized. The fuzzy hit must share its first letter (blocks
 * "tour" -> "hour"). Unknown tokens are dropped.
 */
/**
 * R3: scaffolding that appears in the same shape in thousands of questions
 * ("what are the key facts about X that a beginner should know", "explain X in
 * simple English", "what terminology should an interpreter know about X").
 *
 * These words carry no information about WHICH entry answers the question, so
 * they must not count when deciding whether an entry covers the question —
 * otherwise a correct one-word glossary entry fails the half-coverage rule
 * because the bank wrapped it in eight words of template.
 *
 * Used ONLY by coverage; ranking still uses every resolvable word, so a
 * question about "interpreter" still retrieves the interpreter entries.
 */
const COVERAGE_FILLER = new Set([
  "simple", "simply", "english", "everyday", "word", "words", "used", "use",
  "someone", "anyone", "never", "heard", "short", "patient", "friendly",
  "explanation", "describe", "description", "terminology", "context",
  "interpreter", "interpreters", "know", "key", "facts", "fact", "beginner",
  "basic", "basics", "overview", "summary", "healthcare", "health", "care",
  "quick", "brief", "few", "example", "examples", "help", "understand",
  "give", "need", "want", "looking", "ask", "asking", "questions", "question",
  "using", "ways", "way", "manner", "somebody",
  /* provenance words: the question asks where the answer comes from, not what
   * the term means */
  "approved", "source", "sources", "library", "evidence", "cite", "citation",
  "quote", "passage", "concise", "plain", "language",
  /* modals: pure grammar, never the subject of a question */
  "should", "would", "could", "may", "might", "must", "shall",
]);

/**
 * R3: every content word of a query, in canonical form — INCLUDING words the
 * knowledge base has never seen.
 *
 * `tokenizeQuery` deliberately drops unknown tokens (they cannot be scored),
 * which made the coverage gate lie: "what are the key facts about hypertension"
 * lost "hypertension" on the way in, so an entry that shared only filler words
 * still looked like it covered the question. Coverage has to be measured
 * against what was actually asked.
 *
 * Typos are treated as the word they resolve to (the same fuzzy match ranking
 * uses) — "interpertation" counts as "interpretation". A word that resolves to
 * nothing is kept as itself, so an entry can never appear to cover it.
 */
/** Short tokens one keystroke away from a stopword ("wat", "whst") are the
 * user's typo for that stopword, not a subject. */
function nearStopword(token: string): boolean {
  if (token.length > 5) return false;
  for (const sw of STOPWORDS) {
    if (Math.abs(sw.length - token.length) <= 1 && editDistance(token, sw) <= 1) return true;
  }
  return false;
}

export function coverageTerms(
  text: string,
  rawVocab: ReadonlySet<string>,
): Array<{ raw: string; canonical: string; exact: boolean }> {
  const words = tokenizeText(text).filter(
    (t) =>
      !QUERY_FILLER.has(t) &&
      !COVERAGE_FILLER.has(t) &&
      /* chat-speak ("u", "r", "ur", "2") is not a subject; a real two-letter
       * term ("bp", "iv") simply falls back to the resolvable terms instead. */
      t.length >= 3 &&
      !nearStopword(t),
  );
  const syn = getSynonymMap();
  const out: Array<{ raw: string; canonical: string; exact: boolean }> = [];
  const seen = new Set<string>();
  for (const t of words) {
    let resolved: string | null = null;
    /* R10 (§5.1): `exact` records whether the word the user typed is in the
     * corpus as itself. A fuzzy repair ("heart" -> "hear", "seizure" ->
     * "secure") must never be the only thing supporting an answer. */
    let exact = false;
    if (rawVocab.has(t)) {
      resolved = t;
      exact = true;
    } else {
      const fuzzy = bestVocabMatch(t, rawVocab as Set<string>, assistantConfig.rules.fuzzy);
      if (fuzzy && fuzzy.term[0] === t[0]) resolved = fuzzy.term;
    }
    const base = stem(resolved ?? t);
    const canonical = syn.get(base) ?? base;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push({ raw: t, canonical, exact });
  }
  return out;
}

export function tokenizeQuery(
  text: string,
  rawVocab: ReadonlySet<string>,
): QueryTerm[] {
  const raw = tokenizeText(text);
  const out: QueryTerm[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    if (QUERY_FILLER.has(t)) continue;
    let resolved: string | null = null;
    if (rawVocab.has(t)) {
      resolved = t;
    } else {
      const fuzzy = bestVocabMatch(t, rawVocab as Set<string>, assistantConfig.rules.fuzzy);
      if (fuzzy && fuzzy.term[0] === t[0]) resolved = fuzzy.term;
    }
    if (!resolved) continue;
    const canonical = stem(resolved);
    const syn = getSynonymMap();
    const final = syn.get(canonical) ?? canonical;
    if (!seen.has(final)) {
      seen.add(final);
      out.push({ raw: resolved, canonical: final });
    }
  }
  return out;
}
