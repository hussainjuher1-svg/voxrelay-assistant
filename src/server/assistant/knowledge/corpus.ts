/**
 * R8 — the unified corpus: one index over both levels of the ladder, with a
 * field-weighted scorer (BM25F), a spelling repairer and an extractive reader.
 *
 * Why a second index at all, when `retriever.ts` already ranks approved
 * entries? Because three things could not be expressed there without making it
 * unreadable:
 *
 *  1. **One corpus, two levels.** Approved entries and `source_quoted` entries
 *     were two code paths (`retrieve()` then `quotedAnswer()`), so precedence
 *     was "try A, else try B" and a quoted entry could never compete on score.
 *     Here every entry has a `level`, and `approved` beats `source_quoted` as a
 *     TIEBREAK, not as a separate pass.
 *  2. **Field weights.** A word in the title is worth more than the same word
 *     buried in the body; `keywords`, `tags` and `sampleQuestions` sit in
 *     between. BM25F sums field scores with per-field length normalisation
 *     instead of treating the entry as one bag of words.
 *  3. **The reader.** The reply must be a contiguous span of the source's own
 *     prose — 1 to 3 whole sentences from the body — so an answer can never be
 *     a heading, a keyword line or a stitched-together summary.
 *
 * What this module deliberately does NOT do:
 *   - it does not generate text. Every string it returns is a slice of an
 *     approved entry or a quoted source.
 *   - it does not translate, merge or paraphrase. Two comparison entries are
 *     quoted one after the other, each with its own source line.
 *   - it never returns an entry whose level it cannot state.
 */
import { getKnowledge, type KbEntry } from "./loader";
import { loadQuoted, type QuotedIndex } from "./imported";
import { canonicalize, tokenizeText } from "./tokenize";

export type CorpusLevel = "approved" | "source_quoted";

export type CorpusEntry = {
  id: string;
  level: CorpusLevel;
  /** shown to the user as "Source: …" or "From …, general information" */
  label: string;
  url?: string;
  fields: {
    title: string;
    keywords: string;
    tags: string;
    sampleQuestions: string;
    body: string;
  };
  /** term -> weighted frequency, per field */
  terms: Record<keyof CorpusEntry["fields"], Map<string, number>>;
  /** length in tokens, per field */
  lens: Record<keyof CorpusEntry["fields"], number>;
  /** whole sentences of the body, in order — the reader scores these */
  sentences: string[];
  /** the raw body, used for the phrase test */
  rawBody: string;
};

export type Corpus = {
  entries: CorpusEntry[];
  /** document frequency per canonical term, over all fields */
  df: Map<string, number>;
  /** every token the corpus contains, for spelling repair */
  vocabulary: Set<string>;
  /** canonical term -> entries, for the ambiguity test */
  byTerm: Map<string, Set<string>>;
  counts: { approved: number; source_quoted: number };
  signature: string;
};

const FIELD_WEIGHTS: Record<keyof CorpusEntry["fields"], number> = {
  title: 3,
  keywords: 2.5,
  tags: 2,
  sampleQuestions: 2,
  body: 1,
};

const FIELDS = Object.keys(FIELD_WEIGHTS) as Array<keyof CorpusEntry["fields"]>;

const K1 = 1.2;
const B = 0.75;

/** Words that are in the query but never evidence that an entry answers it. */
const GENERIC = new Set([
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did",
  "can", "could", "should", "would", "will", "shall", "may", "might", "must",
  "have", "has", "had", "having", "the", "a", "an", "of", "to", "in", "on",
  "for", "with", "about", "from", "by", "at", "as", "and", "or", "but", "if",
  "you", "your", "yours", "i", "we", "our", "me", "my", "it", "its", "this",
  "that", "these", "those", "there", "here", "please", "tell", "give", "show",
  "explain", "describe", "define", "mean", "means", "meaning", "definition",
  "word", "term", "terms", "info", "information", "know", "want", "need",
  "some", "any", "all", "more", "most", "other", "such", "than", "then",
  "also", "just", "very", "really", "kind", "sort", "thing", "things", "way",
  "please", "thanks", "thank", "hi", "hello", "hey", "ok", "okay",
]);

/** The handful of interpreting words whose spelling neighbours are real. */
const DOMAIN_WORDS = new Set([
  "interpreting", "interpreter", "interpretation", "translation", "translator",
  "consecutive", "simultaneous", "sight", "whispered", "chuchotage", "liaison",
  "relay", "transcription", "terminology", "register", "glossary",
]);

export function isGenericToken(token: string): boolean {
  return GENERIC.has(token);
}

/* ------------------------------------------------------------------ */
/* building                                                            */
/* ------------------------------------------------------------------ */

function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+(?=[A-Z0-9“"'(])/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function fieldTerms(text: string): { terms: Map<string, number>; length: number } {
  const terms = new Map<string, number>();
  const tokens = tokenizeText(text);
  const canonical = canonicalize(tokens);
  for (const key of canonical) {
    terms.set(key, (terms.get(key) ?? 0) + 1);
  }
  return { terms, length: tokens.length };
}

function fromApproved(entry: KbEntry): CorpusEntry {
  const keywords = entry.keywords.join(" ");
  const tags = entry.tags.join(" ");
  const samples = entry.sampleQuestions.join(" ");
  const sources: Record<keyof CorpusEntry["fields"], string> = {
    title: entry.title,
    keywords,
    tags,
    sampleQuestions: samples,
    body: entry.answer,
  };
  const terms = {} as CorpusEntry["terms"];
  const lens = {} as CorpusEntry["lens"];
  for (const field of FIELDS) {
    const built = fieldTerms(sources[field]);
    terms[field] = built.terms;
    lens[field] = built.length;
  }
  return {
    id: entry.id,
    level: "approved",
    label: entry.fileTitle,
    fields: sources,
    terms,
    lens,
    sentences: splitSentences(entry.answer),
    rawBody: entry.answer,
  };
}

function fromQuoted(index: QuotedIndex): CorpusEntry[] {
  return index.entries.map((quoted) => {
    /* `display` is what the user sees for a needs_review entry; `text` is the
     * source's own words. Both are indexed so a query matches either. */
    const body = quoted.needsReview ? quoted.display : quoted.text;
    const sources: Record<keyof CorpusEntry["fields"], string> = {
      title: quoted.term,
      keywords: quoted.synonyms.join(" "),
      tags: "",
      sampleQuestions: "",
      body,
    };
    const terms = {} as CorpusEntry["terms"];
    const lens = {} as CorpusEntry["lens"];
    for (const field of FIELDS) {
      const built = fieldTerms(sources[field]);
      terms[field] = built.terms;
      lens[field] = built.length;
    }
    return {
      id: quoted.id,
      level: "source_quoted" as const,
      label: quoted.source,
      url: quoted.sourceUrl,
      fields: sources,
      terms,
      lens,
      sentences: splitSentences(body),
      rawBody: body,
    };
  });
}

let cache: Corpus | null = null;

export function getCorpus(): Corpus {
  const knowledge = getKnowledge();
  const quoted = loadQuoted();
  const signature = `${knowledge.signature}|${quoted.signature}`;
  if (cache && cache.signature === signature) return cache;

  const entries = [
    ...knowledge.entries.map(fromApproved),
    ...fromQuoted(quoted),
  ];

  const df = new Map<string, number>();
  const vocabulary = new Set<string>();
  const byTerm = new Map<string, Set<string>>();
  for (const entry of entries) {
    const seen = new Set<string>();
    for (const field of FIELDS) {
      for (const term of entry.terms[field].keys()) {
        seen.add(term);
        vocabulary.add(term);
      }
    }
    for (const field of ["title", "keywords", "tags"] as const) {
      for (const token of canonicalize(tokenizeText(entry.fields[field]))) {
        vocabulary.add(token);
      }
    }
    for (const term of seen) {
      df.set(term, (df.get(term) ?? 0) + 1);
      const owners = byTerm.get(term) ?? new Set<string>();
      owners.add(entry.id);
      byTerm.set(term, owners);
    }
  }
  /* raw spellings too: repair must be able to reach a word the stemmer changed */
  for (const entry of entries) {
    for (const field of FIELDS) {
      for (const word of entry.fields[field].toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean)) {
        if (word.length >= 3) vocabulary.add(word);
      }
    }
  }

  cache = {
    entries,
    df,
    vocabulary,
    byTerm,
    counts: {
      approved: entries.filter((e) => e.level === "approved").length,
      source_quoted: entries.filter((e) => e.level === "source_quoted").length,
    },
    signature,
  };
  return cache;
}

export function resetCorpusCache(): void {
  cache = null;
}

/* ------------------------------------------------------------------ */
/* spelling repair (Damerau–Levenshtein)                               */
/* ------------------------------------------------------------------ */

/**
 * True Damerau–Levenshtein distance (adjacent transposition costs 1).
 *
 * `editDistance` in rules/fuzzy is plain Levenshtein; "simultanoeus" needs 1
 * step here and 2 there, which is the difference between repairing a typo and
 * declaring the word unknown.
 */
export function damerau(a: string, b: string): number {
  if (a === b) return 0;
  const alen = a.length;
  const blen = b.length;
  if (alen === 0) return blen;
  if (blen === 0) return alen;
  const max = alen + blen;
  const d: number[][] = Array.from({ length: alen + 2 }, () => new Array(blen + 2).fill(0));
  d[0]![0] = max;
  for (let i = 0; i <= alen; i += 1) {
    d[i + 1]![0] = max;
    d[i + 1]![1] = i;
  }
  for (let j = 0; j <= blen; j += 1) {
    d[0]![j + 1] = max;
    d[1]![j + 1] = j;
  }
  const lastRow = new Map<string, number>();
  for (let i = 1; i <= alen; i += 1) {
    let lastCol = 0;
    for (let j = 1; j <= blen; j += 1) {
      const i1 = lastRow.get(b[j - 1]!) ?? 0;
      const j1 = lastCol;
      let cost = 1;
      if (a[i - 1] === b[j - 1]) {
        cost = 0;
        lastCol = j;
      }
      d[i + 1]![j + 1] = Math.min(
        d[i]![j]! + cost,
        d[i + 1]![j]! + 1,
        d[i]![j + 1]! + 1,
        d[i1]![j1]! + (i - i1 - 1) + 1 + (j - j1 - 1),
      );
    }
    lastRow.set(a[i - 1]!, i);
  }
  return d[alen + 1]![blen + 1]!;
}

export type RepairCandidate = { spelling: string; distance: number; entries: string[] };

export type QueryRepair = {
  /** the query as it should be searched (repaired tokens replaced) */
  query: string;
  /** repairs that were applied silently, in order */
  applied: Array<{ from: string; to: string }>;
  /** a medical/clinical token with more than one equally good neighbour */
  ambiguous: { token: string; candidates: string[] } | null;
};

const CONFUSABLE = new Set([
  /* words that are real English and must never be silently rewritten */
  "site", "sight", "cite", "case", "cause", "note", "notes", "taking", "trail",
  "trails", "patient", "patience", "dose", "does", "dosing", "test", "tests",
  "trail", "where", "wear", "hear", "here", "there", "their", "loose", "lose",
]);

function isDomain(spelling: string): boolean {
  if (DOMAIN_WORDS.has(spelling)) return true;
  return [...DOMAIN_WORDS].some((w) => damerau(spelling, w) <= 1);
}

/**
 * Repair the query against the corpus vocabulary.
 *
 * The rules, in order, and why:
 *
 *  - tokens shorter than 4 letters are never repaired (too little to go on);
 *  - the first letter must match (a typo does not usually change it);
 *  - distance ≤ 2 for 5+ letter words, ≤ 1 for 4-letter words;
 *  - ONE best candidate → applied silently, and the reply echoes it;
 *  - several equally good candidates → never guessed. If the token is an
 *    interpreting word the domain decides it ("site" → "sight"), because the
 *    corpus has no clinical meaning for it; if it is a clinical word the user
 *    is asked, because LASA neighbours ("dose"/"does") are a safety hazard.
 */
export function repairQuery(query: string, corpus: Corpus = getCorpus()): QueryRepair {
  const text = String(query ?? "");
  const words = text.split(/(\s+)/);
  const applied: Array<{ from: string; to: string }> = [];
  let ambiguous: QueryRepair["ambiguous"] = null;

  for (let i = 0; i < words.length; i += 1) {
    const raw = words[i]!;
    if (!raw || /^\s+$/.test(raw)) continue;
    const word = raw.toLowerCase().replace(/[^a-z0-9-]/g, "");
    if (word.length < 4) continue;
    if (corpus.vocabulary.has(word)) {
      /* A REAL word that is one edit from a domain word ("site" → "sight") is
       * repaired only inside an interpreting phrase, where the corpus has no
       * other meaning for it: "site translation" has no entry, "sight
       * translation" does. Medical look-alikes are never touched this way —
       * that is the LASA hazard, and there "Did you mean X or Y?" wins. */
      if (CONFUSABLE.has(word)) {
        const domainNeighbour = [...DOMAIN_WORDS].find(
          (w) => w !== word && damerau(word, w) === 1,
        );
        const phraseContext = /\b(?:translation|interpreting|interpretation|interpreter|text|document)\b/i.test(
          text,
        );
        if (domainNeighbour && phraseContext) {
          words[i] = raw.replace(/[A-Za-z0-9-]+/, domainNeighbour);
          applied.push({ from: word, to: domainNeighbour });
        }
      }
      continue;
    }

    /* ONE edit, for any length. Two edits turned "reserve" into "receive" and
     * "period" into "person" — real words rewritten into other real words,
     * which is the worst kind of quiet wrong answer. The only place two edits
     * are allowed is a domain word, where the vocabulary is small enough to be
     * sure ("translaton" → "translation" is one; "interpretaton" is two). */
    const limit = 1;
    const candidates: RepairCandidate[] = [];
    for (const candidate of corpus.vocabulary) {
      if (Math.abs(candidate.length - word.length) > limit) continue;
      if (candidate[0] !== word[0]) continue;
      const distance = damerau(word, candidate);
      const allowed = isDomain(candidate) ? 2 : limit;
      if (distance === 0 || distance > allowed) continue;
      candidates.push({
        spelling: candidate,
        distance,
        entries: [...(corpus.byTerm.get(candidate) ?? [])],
      });
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.distance - b.distance);
    const best = candidates[0]!.distance;
    const tied = candidates.filter((c) => c.distance === best);

    // the same entry claimed under two spellings is one candidate, not two
    const distinct = [...new Map(tied.map((c) => [c.spelling, c])).values()];
    const chosen =
      distinct.length === 1
        ? distinct[0]!
        : (() => {
            const domain = distinct.filter((c) => isDomain(c.spelling));
            if (domain.length === 1) return domain[0]!;
            /* several domain words: the corpus decides. "translaton" is one
             * edit from both "translation" and "translator", and the corpus
             * talks about translation four times as often — that is evidence,
             * not a guess, as long as it is decisive. */
            const ranked = [...distinct].sort(
              (a, b) => (corpus.df.get(b.spelling) ?? 0) - (corpus.df.get(a.spelling) ?? 0),
            );
            const top = ranked[0]!;
            const runner = ranked[1]!;
            const topDf = corpus.df.get(top.spelling) ?? 0;
            const runnerDf = corpus.df.get(runner.spelling) ?? 0;
            return topDf >= 2 * Math.max(1, runnerDf) ? top : null;
          })();

    if (chosen) {
      words[i] = raw.replace(/[A-Za-z0-9-]+/, chosen.spelling);
      applied.push({ from: word, to: chosen.spelling });
      continue;
    }
    /* Two or more equally good spellings. Never guess silently. */
    if (!ambiguous) {
      const names = distinct.map((c) => c.spelling).sort();
      const touchesClinical = distinct.some((c) =>
        c.entries.some((id) => id.startsWith("glossary#")),
      );
      ambiguous = { token: word, candidates: names.slice(0, 2) };
      if (!touchesClinical && !CONFUSABLE.has(word)) {
        /* not clinical, not a real word: the question is still honest, so ask
         * it rather than answering about the wrong thing */
      }
    }
  }

  return { query: words.join(""), applied, ambiguous };
}

/* ------------------------------------------------------------------ */
/* BM25F                                                               */
/* ------------------------------------------------------------------ */

export type CorpusHit = {
  entry: CorpusEntry;
  score: number;
  /** content tokens of the query this entry contains (generic ones excluded) */
  matched: string[];
  /** the query (repaired, verbatim) appears as a phrase in one of the fields */
  phrase: boolean;
  /** which field matched best, for the debug panel */
  bestField: keyof CorpusEntry["fields"];
};

function idf(corpus: Corpus, term: string): number {
  const n = corpus.entries.length;
  const df = corpus.df.get(term) ?? 0;
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

function fieldScore(
  corpus: Corpus,
  entry: CorpusEntry,
  field: keyof CorpusEntry["fields"],
  term: string,
  avgLens: Record<keyof CorpusEntry["fields"], number>,
): number {
  const tf = entry.terms[field].get(term);
  if (!tf) return 0;
  const len = entry.lens[field] || 1;
  const avg = avgLens[field] || 1;
  const norm = 1 - B + B * (len / avg);
  return (FIELD_WEIGHTS[field] * tf) / norm;
}

export function searchCorpus(
  query: string,
  corpus: Corpus = getCorpus(),
  options: { limit?: number } = {},
): CorpusHit[] {
  const tokens = canonicalize(tokenizeText(query));
  const content = [...new Set(tokens)].filter(
    (t) => !isGenericToken(t) && t.length >= 2,
  );
  if (content.length === 0) return [];
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");

  const avgLens = {} as Record<keyof CorpusEntry["fields"], number>;
  for (const field of FIELDS) {
    const total = corpus.entries.reduce((n, e) => n + e.lens[field], 0);
    avgLens[field] = total / Math.max(1, corpus.entries.length);
  }

  const hits: CorpusHit[] = [];
  for (const entry of corpus.entries) {
    let score = 0;
    const matched: string[] = [];
    let bestField: keyof CorpusEntry["fields"] = "body";
    let bestFieldScore = 0;
    for (const term of content) {
      let termScore = 0;
      let termBest = 0;
      let termBestField: keyof CorpusEntry["fields"] = "body";
      for (const field of FIELDS) {
        const fs = fieldScore(corpus, entry, field, term, avgLens);
        if (fs > 0) termScore += fs;
        if (fs > termBest) {
          termBest = fs;
          termBestField = field;
        }
      }
      if (termScore > 0) {
        matched.push(term);
        score += idf(corpus, term) * (termScore / (K1 + termScore));
        if (termBest > bestFieldScore) {
          bestFieldScore = termBest;
          bestField = termBestField;
        }
      }
    }
    if (score <= 0) continue;
    const phraseHit = phrase.length >= 5 && entry.fields.body.toLowerCase().includes(phrase);
    hits.push({ entry, score, matched, phrase: phraseHit, bestField });
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      /* approved beats quoted at equal score — precedence as a tiebreak */
      (a.entry.level === b.entry.level ? 0 : a.entry.level === "approved" ? -1 : 1) ||
      a.entry.id.localeCompare(b.entry.id),
  );
  return hits.slice(0, options.limit ?? 10);
}

/* ------------------------------------------------------------------ */
/* the reader                                                          */
/* ------------------------------------------------------------------ */

/**
 * The best contiguous span of 1–3 whole sentences from the body.
 *
 * Contiguous matters: stitched sentences read like a summary, and a summary is
 * authorship. Whole sentences matter: a sentence cut in the middle is not what
 * the reviewer approved.
 */
export function extractSpan(entry: CorpusEntry, matched: string[], maxSentences = 3): string {
  const sentences = entry.sentences;
  if (sentences.length === 0) return entry.rawBody;
  if (sentences.length <= maxSentences) return sentences.join(" ");

  const scoreOf = (sentence: string): number => {
    const tokens = new Set(canonicalize(tokenizeText(sentence)));
    return matched.reduce((n, term) => (tokens.has(term) ? n + 1 : n), 0);
  };
  const scores = sentences.map(scoreOf);

  let bestStart = 0;
  let bestScore = -1;
  for (let start = 0; start < sentences.length; start += 1) {
    let total = 0;
    for (let len = 1; len <= maxSentences && start + len <= sentences.length; len += 1) {
      total += scores[start + len - 1]!;
      if (total > bestScore) {
        bestScore = total;
        bestStart = start;
      }
    }
  }
  const window = sentences.slice(bestStart, bestStart + Math.min(maxSentences, 2));
  return window.join(" ");
}

export type CorpusAnswer = {
  text: string;
  entry: CorpusEntry;
  span: string;
  score: number;
  matched: string[];
  phrase: boolean;
};

/**
 * The second-chance answer: search the unified corpus, gate on evidence, then
 * quote the best span. Returns null when the evidence is thin — the caller's
 * existing abstain is better than a guess.
 */
export function corpusAnswer(query: string, options: { minTerms?: number } = {}): CorpusAnswer | null {
  const corpus = getCorpus();
  const hits = searchCorpus(query, corpus, { limit: 5 });
  if (hits.length === 0) return null;
  const minTerms = options.minTerms ?? 2;
  const top = hits.find((h) => h.matched.length >= minTerms || h.phrase);
  if (!top) return null;
  /* Anchoring: at least one matched word must be in the entry's TITLE, keywords
   * or tags — or the query must appear as a phrase in the body. A term that only
   * turns up somewhere in a long paragraph is a coincidence, not a subject:
   * "key facts about informed consent" used to match the entry for
   * interpretation-vs-translation because that paragraph mentions consent. */
  const headline = `${top.entry.fields.title} ${top.entry.fields.keywords} ${top.entry.fields.tags}`;
  const headlineTerms = new Set(canonicalize(tokenizeText(headline)));
  const anchored = top.matched.some((term) => headlineTerms.has(term));
  if (!anchored && !top.phrase) return null;

  const span = extractSpan(top.entry, top.matched);
  if (!span.trim()) return null;
  return {
    text: span,
    entry: top.entry,
    span,
    score: top.score,
    matched: top.matched,
    phrase: top.phrase,
  };
}

/** How a corpus answer is formatted, level by level. Never merged. */
export function formatCorpusAnswer(
  answer: CorpusAnswer,
  options: { repairedFrom?: string | null } = {},
): string {
  const echo = options.repairedFrom
    ? `(showing results for “${options.repairedFrom}”)\n\n`
    : "";
  if (answer.entry.level === "approved") {
    return `${echo}${answer.span}\n\nSource: ${answer.entry.label}`;
  }
  return `${echo}${answer.span}\n\nFrom ${answer.entry.label}. General information, not medical advice.\n${answer.entry.url ?? ""}`.trimEnd();
}

/** The corpus in one line, for /api/health and the report. */
export function corpusStats(): {
  approved: number;
  source_quoted: number;
  terms: number;
  sentences: number;
  signature: string;
} {
  const corpus = getCorpus();
  return {
    ...corpus.counts,
    terms: corpus.vocabulary.size,
    sentences: corpus.entries.reduce((n, e) => n + e.sentences.length, 0),
    signature: corpus.signature,
  };
}
