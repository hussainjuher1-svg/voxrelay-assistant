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
import {
  cosine,
  embeddingIndexReason,
  embeddingSignature,
  entryText,
  entryVector,
  loadEmbeddingIndex,
  queryVectorFor,
} from "./embeddings";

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

/* ------------------------------------------------------------------ */
/* the semantic side                                                   */
/* ------------------------------------------------------------------ */

/**
 * The text an entry is embedded as.
 *
 * Headline + first body sentence, not the whole body. The headline says what the
 * entry is about; the first sentence says it in prose. Embedding the whole body
 * blurs entries that share vocabulary about sessions in general.
 */
export function semanticText(entry: CorpusEntry): string {
  const first = entry.sentences[0] ?? "";
  return entryText(
    [entry.fields.title, entry.fields.keywords, entry.fields.tags, entry.fields.sampleQuestions, first]
      .filter(Boolean)
      .join(" "),
  );
}

let staleChecked = false;
let staleLogged = false;

/**
 * Is `knowledge/embeddings.json` still a description of this corpus?
 *
 * If it is not, the semantic score is not used at all. Ranking today's entries
 * against yesterday's vectors is worse than ranking them lexically: the wrong
 * entry looks confidently relevant.
 */
function semanticAvailable(corpus: Corpus): boolean {
  if (!loadEmbeddingIndex()) return false;
  if (!staleChecked) {
    staleChecked = true;
    const expected = embeddingSignature(
      corpus.entries.map((entry) => ({ id: entry.id, text: semanticText(entry) })),
    );
    const actual = loadEmbeddingIndex()!.signature;
    if (expected !== actual) {
      staleLogged = true;
      return false;
    }
  }
  return !staleLogged;
}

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
    /* Six letters, not four. Four-letter English words are almost all within
     * one edit of another real word ("role" → "rule", "site" → "sight"), and
     * rewriting one into the other changes the question. Long words are where
     * typos actually live: translaton, simultanoeus, interpreating. */
    if (word.length < 6) continue;
    /* R12: a frame word is never a misspelling to repair. It says HOW to answer
     * ("what terminology or CONTEXT should an interpreter know about X"), it
     * does not name a subject — and "context" is one edit from "content", so the
     * repair used to rewrite it and echo `“content” for “context”` on every row
     * that used the phrase. The question was then searched as something the
     * person never asked. */
    if (FRAME_TERMS.has(word)) continue;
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
    /* Two or more equally good spellings, and the corpus cannot decide. Asking
     * the user is only worth it when the choice is DANGEROUS or obvious: a
     * clinical word (dose/does, the LASA hazard) or a real English word that
     * looks like the thing they meant. For anything else the honest move is to
     * leave the typo alone and let the normal abstain answer — asking "did you
     * mean X or Y?" about every ambiguous token turned into one canned question
     * for thousands of rows. */
    const touchesClinical = distinct.some((c) =>
      c.entries.some((id) => id.startsWith("glossary#")),
    );
    if (!ambiguous && (touchesClinical || CONFUSABLE.has(word))) {
      ambiguous = { token: word, candidates: distinct.map((c) => c.spelling).sort().slice(0, 2) };
    }
  }

  /* R12: one repair per word. The loop walks the query as it is being
   * rewritten, so a word that was already repaired can be visited again and
   * pushed a second (and third) time — the echo then read `“cancel” for
   * “cancer”, “cancel” for “cancer”`. Only the first occurrence of each
   * (from, to) pair is kept; the rewritten query itself is unaffected. */
  const deduped = [...new Map(applied.map((r) => [`${r.from}\u0000${r.to}`, r])).values()];
  return { query: words.join(""), applied: deduped, ambiguous };
}

/* ------------------------------------------------------------------ */
/* BM25F                                                               */
/* ------------------------------------------------------------------ */

export type CorpusHit = {
  entry: CorpusEntry;
  /** combined score used for ordering (lexical/semantic blend) */
  score: number;
  /** the BM25F score alone */
  lexical: number;
  /** cosine similarity to the query, 0 when the semantic layer is off */
  semantic: number;
  matched: string[];
  phrase: boolean;
  bestField: keyof CorpusEntry["fields"];
  /** repairs applied to the query before scoring (echoed in the reply) */
  repairs?: Array<{ from: string; to: string }>;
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

/** How much of the final score is lexical, and how much is semantic. */
const LEXICAL_WEIGHT = 0.6;
const SEMANTIC_WEIGHT = 0.4;
/** BM25F saturation: a score of this size is "about half" the lexical evidence */
const LEXICAL_SATURATION = 6;
/** A cosine this high is evidence on its own, even with no shared word. */
/**
 * R10: words that appear in almost every entry of this corpus, so sharing one
 * of them says nothing about what a question is about. They can still count as
 * anchored terms (two are required), but they can never be the only reason an
 * entry is chosen — the subject has to be in the entry's own headline.
 */
const CORPUS_GENERIC = new Set([
  "interpreter", "interpreters", "interpreting", "interpretation", "language",
  "languages", "service", "services", "session", "sessions", "booking", "book",
  "patient", "patients", "request", "requests", "communication", "team",
]);

/**
 * R11: words that describe HOW an answer should be phrased, never WHAT it is
 * about. "what terminology or context should an interpreter know about vaginal
 * discharge" is a question about vaginal discharge; *terminology* and *context*
 * are the frame around it. They can still be matched — the glossary sensor does
 * answer "how should I render a term" — but they cannot be the word that decides
 * which entry answers.
 */
const FRAME_TERMS = new Set([
  "terminology", "term", "terms", "context", "contexts", "definition",
  "definitions", "meaning", "mean", "means", "know", "knows", "information",
  "info", "fact", "facts", "detail", "details", "overview", "background",
  "example", "examples", "usage", "use", "uses", "basics", "summary", "explain",
  /* R12: the tail of "…and what is it used for?" — an anaphor plus the filler
   * verb around it, never a subject */
  "it", "used", "for", "that", "this", "those", "these", "one", "ones",
  "someone", "somebody", "anything", "something", "mean", "meant", "does", "do",
]);

/** The prepositions that introduce a subject rather than the frame. */
const SUBJECT_LEAD = /\b(?:about|regarding|concerning|for|on)\b/i;

/**
 * R12: an entry that is ABOUT the frame itself — a glossary's "how to render a
 * term" section, a "terms used on this page" list. Such an entry can be the
 * right answer to a how-to-render question and is never the right answer to a
 * question about a clinical subject.
 */
const META_ENTRY_TITLE = /\b(?:glossary|terminology|terms?|how\s+to|render)/i;

/**
 * The HEAD of the question's subject: the last content word of the phrase that
 * follows "about" (or of the whole question when there is no such phrase).
 *
 * "…about vaginal discharge" -> "discharge". That is the word the answer has to
 * be about. Returns null when the question has no subject of its own — a
 * question that is only frame ("what terminology should an interpreter use") is
 * decided by the older rules, not by this one.
 */
/**
 * R12: the entry an answer belongs to must NAME the subject — its title or its
 * keyword list. This is the rule the corpus second chance is held to, and it is
 * exported so the question-bank classifier can hold an ANSWERED_WITH_SOURCE row
 * to the same bar: "What does privacy notice mean?" answered with the
 * confidentiality paragraph shares no subject with the entry it came from, and
 * that is a canned reply however few 50-row buckets it lands in.
 */
export function entryNamesSubject(entry: CorpusEntry, subject: string | null): boolean {
  if (!subject) return false;
  const headline = canonicalize(
    tokenizeText(`${entry.fields.title} ${entry.fields.keywords} ${entry.fields.tags}`),
  );
  if (headline.includes(subject)) return true;
  /* one edit for a long subject: "interpertation" is "interpretation" */
  if (subject.length < 6) return false;
  const allowed = subject.length >= 8 ? 2 : 1;
  return headline.some(
    (w) =>
      w[0] === subject[0] &&
      Math.abs(w.length - subject.length) <= allowed &&
      /* the same bounded-distance function the rest of the module uses */
      damerau(subject, w) <= allowed,
  );
}

export function subjectHeadOf(text: string): string | null {
  const raw = String(text ?? "");
  const content = (phrase: string) =>
    canonicalize(tokenizeText(phrase)).filter(
      (t) => !isGenericToken(t) && !CORPUS_GENERIC.has(t) && !FRAME_TERMS.has(t),
    );
  /* R12: the FIRST preposition that actually introduces a subject wins.
   * "…and what is it used for?" ends on a preposition too, so taking the last
   * match left an empty phrase and the head went missing exactly on the long
   * composed questions this rule exists to check. */
  const lead = new RegExp(SUBJECT_LEAD.source, "gi");
  let candidate: RegExpExecArray | null;
  while ((candidate = lead.exec(raw)) !== null) {
    const words = content(raw.slice(candidate.index + candidate[0].length));
    if (words.length > 0) return words[words.length - 1]!;
  }
  const all = content(raw);
  return all.length > 0 ? all[all.length - 1]! : null;
}

/**
 * Sections of a markdown entry, with the words that name each one: its heading
 * and the `keywords:` line that belongs to it.
 *
 * The glossary is one entry with thirty sections, each declaring its own
 * keywords. Anchoring at entry level therefore says "the glossary mentions
 * discharge" when the question is about vaginal discharge; anchoring at section
 * level says what the section the span came from is actually about.
 */
function bodySections(entry: CorpusEntry): Array<{ text: string; headline: Set<string> }> {
  const lines = String(entry.rawBody ?? "").split("\n");
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } | null = null;
  for (const line of lines) {
    if (/^#{2,3}\s+/.test(line)) {
      current = { heading: line.replace(/^#{2,3}\s+/, ""), lines: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { heading: "", lines: [] };
      sections.push(current);
    }
    current.lines.push(line);
  }
  return sections.map((section) => {
    const keywords = section.lines
      .filter((l) => /^\s*[-*]\s*keywords:/i.test(l))
      .map((l) => l.replace(/^\s*[-*]\s*keywords:\s*/i, ""))
      .join(" ");
    return {
      text: section.lines.join(" "),
      headline: new Set(canonicalize(tokenizeText(`${section.heading} ${keywords}`))),
    };
  });
}

/** Which section does this span live in? Null when the body has no headings. */
function sectionFor(entry: CorpusEntry, span: string): Set<string> | null {
  const sections = bodySections(entry);
  if (sections.length === 0) return null;
  const probe = canonicalize(tokenizeText(span)).slice(0, 8).join(" ");
  if (probe.length === 0) return null;
  for (const section of sections) {
    const body = canonicalize(tokenizeText(section.text)).join(" ");
    if (body.includes(probe)) return section.headline;
  }
  return null;
}

export const SEMANTIC_STRONG = 0.5;
/** Below this cosine, a lexically-anchored match is a coincidence, not a subject. */
export const SEMANTIC_CONFIRM = 0.35;

export function searchCorpus(
  query: string,
  corpus: Corpus = getCorpus(),
  options: { limit?: number; vector?: Float32Array | null } = {},
): CorpusHit[] {
  const tokens = canonicalize(tokenizeText(query));
  const content = [...new Set(tokens)].filter(
    (t) => !isGenericToken(t) && t.length >= 2,
  );
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");

  /* The semantic half. `vector` lets an async caller pass the query embedding it
   * already computed; otherwise the cached one for this exact text is used.
   * Neither exists on a cold synchronous path, and then the lexical score is
   * the whole score — which is exactly the behaviour that shipped in R8. */
  const queryVector = options.vector ?? queryVectorFor(query);
  const useSemantic = queryVector !== null && semanticAvailable(corpus);
  if (content.length === 0 && !useSemantic) return [];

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
    const semantic = useSemantic
      ? Math.max(0, cosine(queryVector!, entryVector(entry.id) ?? ZERO_VECTOR))
      : 0;
    if (score <= 0 && semantic < SEMANTIC_STRONG) continue;
    const phraseHit = phrase.length >= 5 && entry.fields.body.toLowerCase().includes(phrase);
    const lexicalNorm = score / (score + LEXICAL_SATURATION);
    const combined =
      (content.length > 0 ? LEXICAL_WEIGHT * lexicalNorm : 0) + SEMANTIC_WEIGHT * semantic;
    hits.push({
      entry,
      score: Number(combined.toFixed(6)),
      lexical: Number(score.toFixed(6)),
      semantic: Number(semantic.toFixed(4)),
      matched,
      phrase: phraseHit,
      bestField,
    });
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      b.lexical - a.lexical ||
      /* approved beats quoted at equal score — precedence as a tiebreak */
      (a.entry.level === b.entry.level ? 0 : a.entry.level === "approved" ? -1 : 1) ||
      a.entry.id.localeCompare(b.entry.id),
  );
  return hits.slice(0, options.limit ?? 10);
}

const ZERO_VECTOR = new Float32Array(384);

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
  semantic?: number;
  matched: string[];
  phrase: boolean;
  /** R11: only the words the repair actually changed, so the echo can say so. */
  repairedWords?: Array<{ from: string; to: string }>;
  /**
   * R12: the question's subject is a word of the headline (or of the heading
   * of the section) the served span actually comes from. This is the strictest
   * honest form of "the answer is about the question", and it is what the
   * corpus second chance requires before it may speak.
   */
  selfAnchored: boolean;
};

/**
 * The second-chance answer: search the unified corpus, gate on evidence, then
 * quote the best span. Returns null when the evidence is thin — the caller's
 * existing abstain is better than a guess.
 */
export function corpusAnswer(
  query: string,
  options: {
    minTerms?: number;
    coverageText?: string;
    repairedWords?: Array<{ from: string; to: string }>;
  } = {},
): CorpusAnswer | null {
  const corpus = getCorpus();
  const hits = searchCorpus(query, corpus, { limit: 5 });
  if (hits.length === 0) return null;
  const minTerms = options.minTerms ?? 2;
  const hasSemanticVectors = queryVectorFor(query) !== null;
  const semanticStrong = (h: CorpusHit) => h.semantic >= SEMANTIC_STRONG;
  const top = hits.find((h) => h.matched.length >= minTerms || h.phrase || semanticStrong(h));
  if (!top) return null;
  /* Anchoring: at least one matched word must be in the entry's TITLE, keywords
   * or tags — or the query must appear as a phrase in the body. A term that only
   * turns up somewhere in a long paragraph is a coincidence, not a subject:
   * "key facts about informed consent" used to match the entry for
   * interpretation-vs-translation because that paragraph mentions consent. */
  const headline = `${top.entry.fields.title} ${top.entry.fields.keywords} ${top.entry.fields.tags}`;
  const headlineTerms = new Set(canonicalize(tokenizeText(headline)));
  const anchored = top.matched.filter((term) => headlineTerms.has(term));
  /* R10: at least one anchored term must be the entry's SUBJECT, not a word
   * every entry in a 30-entry corpus contains. Measured on the 8,929-row bank
   * with R8_CORPUS=1: 92 rows were answered with the same span ("Open the
   * booking form, pick the language pair…" 62 times, "Sessions cover intake…"
   * 25 times) for questions like "What does interpreter introduction mean?".
   * In every one of those rows the question's subject — introduction,
   * positioning, fatigue, medical advice request — appears nowhere in the
   * winning entry's title, keywords or tags; only "interpreter" is shared.
   * One shared word is a coincidence, so the subject has to be there. */
  const anchoredSubject = anchored.filter((t) => !CORPUS_GENERIC.has(t));
  /* TWO anchored terms, or the exact phrase. One shared word between a question
   * and an entry's keyword list is the "note-taking answered by history taking"
   * failure; requiring the phrase or two headline words is what makes the
   * second chance safe enough to switch on. */
  /* Evidence stays lexical, and that is a measured decision.
   *
   * The first version let a cosine ≥ SEMANTIC_STRONG admit an entry on its own.
   * On the 8,929-row bank that answered "interpreter introduction", "interpreter
   * fatigue" and "interpreter error" with the booking steps — every sentence
   * containing the word "interpreter" sits close to every other one in a 30-entry
   * corpus, so similarity was high for entries that had nothing to do with the
   * question. Embeddings now RANK the candidates that passed the lexical gate;
   * they do not create candidates. */
  if (anchored.length < 2 && !top.phrase) return null;
  if (anchoredSubject.length === 0 && !top.phrase) return null;
  /* R10: the same rule when the match came in as a phrase. A phrase that the
   * entry happens to contain is not a subject either — "what terminology should
   * an interpreter know about vaginal discharge" matched the glossary's own
   * how-to-read-this-glossary paragraph on a repeated phrase. The question's
   * subject still has to be one of the entry's headline words. */
  if (anchoredSubject.length === 0) {
    const subjectWords = canonicalize(tokenizeText(options.coverageText ?? query)).filter(
      (t) => !CORPUS_GENERIC.has(t),
    );
    if (subjectWords.length === 0) return null;
    if (!subjectWords.some((t) => headlineTerms.has(t))) return null;
  }
  /* R11: head-term anchoring.
   *
   * Everything above asks "does this entry share words with the question?".
   * That is not enough when the question's subject has no entry at all: "what
   * terminology or context should an interpreter know about vaginal discharge"
   * shares *terminology* and *discharge* with the glossary (its keyword list
   * covers hospital discharge), and the glossary's meta-section about how to
   * render terms was served as if it were about vaginal discharge.
   *
   * So the HEAD of the subject phrase — the noun the question is actually about
   * — must be named by the part of the entry the span comes from: the section
   * heading and that section's own keyword line, or (for an entry without
   * headings) the entry headline. A word that merely appears somewhere in the
   * entry no longer decides the answer. */
  const subjectHead = subjectHeadOf(options.coverageText ?? query);
  if (subjectHead) {
    /* R12: an entry whose headline advertises itself as a META entry — "how to
     * render a term", "terms about X" — is frame, not subject. A question the
     * corpus cannot answer ("what is medical terminology equivalence") came back
     * with the glossary's rendering rule because *terminology* is in its title;
     * the head of the question's subject was never what the entry is about. The
     * only exception is a question that is itself about the frame ("how should
     * I render a term"), where the frame IS the subject. */
    const metaEntry =
      META_ENTRY_TITLE.test(top.entry.fields.title) &&
      (FRAME_TERMS.has(subjectHead) || top.matched.every((t) => FRAME_TERMS.has(t)));
    if (metaEntry) return null;
    const spanPreview = extractSpan(top.entry, top.matched);
    const sectionHeadline = sectionFor(top.entry, spanPreview);
    const namesHead = sectionHeadline
      ? sectionHeadline.has(subjectHead)
      : headlineTerms.has(subjectHead);
    if (!namesHead) return null;
  }

  /* Confirmation, not admission: when the semantic layer is live, the winning
   * entry must also be *near* the question. This is what separates "the booking
   * steps mention interpreters" from "the booking steps are what you asked
   * about" on a small, topically crowded corpus. */
  if (hasSemanticVectors && top.semantic < SEMANTIC_CONFIRM) return null;

  const span = extractSpan(top.entry, top.matched);
  if (!span.trim()) return null;
  /* R12: what the served span is actually about. The subject has to be named
   * by that section's own heading/keywords (or the entry headline when the
   * entry has no sections). Without it a question the corpus cannot answer is
   * answered with a neighbour that shares a generic word. */
  const servedSection = sectionFor(top.entry, span);
  const selfAnchored = subjectHead
    ? servedSection
      ? servedSection.has(subjectHead)
      : headlineTerms.has(subjectHead)
    : false;
  return {
    text: span,
    entry: top.entry,
    span,
    selfAnchored,
    score: top.score,
    semantic: top.semantic,
    matched: top.matched,
    phrase: top.phrase,
    ...(options.repairedWords && options.repairedWords.length > 0
      ? { repairedWords: options.repairedWords }
      : {}),
  };
}

/** How a corpus answer is formatted, level by level. Never merged. */
export function formatCorpusAnswer(
  answer: CorpusAnswer,
  options: { repairedFrom?: string | null; repairedWords?: Array<{ from: string; to: string }> } = {},
): string {
  /* R11: the echo names the words that changed, not the rewritten question.
   * Quoting a twenty-word query back at a person reads as noise, and on a long
   * composed query it repeated the phrase the person had already typed
   * ("vaginal discharge vaginal discharge What terminology…"). */
  const repairs = options.repairedWords ?? [];
  const shortQuery =
    options.repairedFrom != null &&
    options.repairedFrom.split(/\s+/).filter(Boolean).length <= 3;
  const echo = options.repairedFrom
    ? repairs.length > 0 && !shortQuery
      ? `(showing results for ${repairs.map((r) => `“${r.to}” for “${r.from}”`).join(", ")})\n\n`
      : `(showing results for “${options.repairedFrom}”)\n\n`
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
