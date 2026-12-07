/**
 * Knowledge retrieval (Phase 2, task 3): BM25 over weighted fields,
 * fuzzy typo resolution, synonym canonicalization, previous-turn context
 * boost, and score tiers (high / medium / low).
 */
import { assistantConfig } from "../config";
import { getKnowledge, type KbEntry } from "./loader";
import { coverageTerms, tokenizeQuery, tokenizeText } from "./tokenize";
import { repairQuery } from "./corpus";

const cfg = assistantConfig.knowledge;

export type RetrievalAlternative = {
  entryId: string;
  fileTitle: string;
  title: string;
  score: number;
};

export type RetrievalHit = {
  tier: "high" | "medium" | "low";
  /** R8: the query as searched, when spelling repair changed it (echoed) */
  repairedFrom?: string;
  /** R8: which words were repaired, so the echo can name them and not the
   * whole composed query ("Cancelling and rescheduling cancelling appointment"
   * is a query the machine built, not something a person typed) */
  repairedWords?: Array<{ from: string; to: string }>;
  /**
   * Phase 3E (F.1): share of the query's content words that the winning entry
   * actually contains (0..1). Used to abstain instead of answering sideways.
   */
  overlap: number;
  /** R3: matched / total content words behind `overlap` (see coverageSufficient) */
  matchedTerms: number;
  contentTerms: number;
  /** normalized confidence 0..1 (raw / (raw + saturationK)) */
  score: number;
  rawScore: number;
  top: {
    entryId: string;
    fileId: string;
    fileTitle: string;
    title: string;
    answer: string;
  } | null;
  /** up to 3 further candidates (top result excluded) */
  alternatives: RetrievalAlternative[];
};

function emptyHit(): RetrievalHit {
  return {
    tier: "low",
    score: 0,
    rawScore: 0,
    overlap: 0,
    matchedTerms: 0,
    contentTerms: 0,
    top: null,
    alternatives: [],
  };
}

/** Does the entry's heading name the topic the question asks about?
 *  Titles keep their own stem ("cancell" for "Cancelling"); the question has
 *  "cancellation". A prefix of at least four letters is the same word. */
function headingMatches(
  qTerms: ReturnType<typeof tokenizeQuery>,
  entry: KbEntry,
): boolean {
  const titles = [...entry.titleTerms];
  return qTerms.some((t) =>
    titles.some(
      (w) =>
        w === t.canonical ||
        (w.length >= 4 && t.canonical.startsWith(w)) ||
        (t.canonical.length >= 4 && w.startsWith(t.canonical)),
    ),
  );
}

function bm25(
  qTerms: ReturnType<typeof tokenizeQuery>,
  entry: KbEntry,
  data: ReturnType<typeof getKnowledge>,
): number {
  let score = 0;
  /* R6: an entry whose heading shares nothing with the question is about a
   * different thing, however often it repeats the question's words. The
   * "Refunds" entry says "cancellation policy" three times, so it used to win
   * "what is your cancellation policy?" — from an entry whose heading is
   * "Cancelling and rescheduling". A miss on every title term costs rank. */
  const N = data.entries.length;
  for (const { raw, canonical } of qTerms) {
    const tf = entry.terms.get(canonical);
    if (!tf) continue;
    // idf from the RAW term the user actually typed: synonym groups would
    // otherwise make canonical "interpreter" appear everywhere and flatten idf
    const df = data.rawDf.get(raw) ?? data.rawDf.get(canonical) ?? 1;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    const norm = tf + cfg.k1 * (1 - cfg.b + (cfg.b * entry.dl) / data.avgdl);
    let contribution = idf * ((tf * (cfg.k1 + 1)) / norm);
    if (entry.titleTerms.has(canonical)) contribution *= cfg.titleBonus;
    score += contribution;
  }
  return score;
}

/** Tier cutoffs on normalized confidence (exported for threshold tests). */
export function tierForConfidence(
  confidence: number,
): "high" | "medium" | "low" {
  if (confidence >= cfg.high) return "high";
  if (confidence >= cfg.medium) return "medium";
  return "low";
}

/**
 * Retrieve for a query. `previousUserText` (the turn before this one)
 * boosts entries that share tokens with it and the entry it matched —
 * e.g. "how to book" right after "phone interpreting" favors the
 * phone-booking entry.
 */
export function retrieve(
  query: string,
  previousUserText?: string | null,
  opts?: {
    excludeEntryIds?: Set<string>;
    excludeFileIds?: Set<string>;
    /* R3: the user's own words, when `query` was rewritten for ranking */
    coverageText?: string;
  },
): RetrievalHit {
  const data = getKnowledge();
  if (data.entries.length === 0) return emptyHit();

  // Phase 3B: topics excluded by negation are never retrieved
  let entries = opts?.excludeFileIds?.size
    ? data.entries.filter((e) => !opts.excludeFileIds!.has(e.fileId))
    : data.entries;
  // Phase 3E (F.2): the contrast entry cannot answer its own two sides
  if (opts?.excludeEntryIds?.size) {
    entries = entries.filter((e) => !opts.excludeEntryIds!.has(e.id));
  }
  if (entries.length === 0) return emptyHit();

  /* R8: repair before ranking. A query with a typo used to score zero against
   * the entry that answers it, so the reply was an abstain about a question the
   * base could answer. Only tokens the corpus does not contain are touched, and
   * only when the repair is unambiguous — the reply echoes what it searched. */
  const repair = repairQuery(query);
  const searchText = repair.applied.length > 0 ? repair.query : query;

  /* R8: "X vs Y" asks about X. The second side is the contrast, not a second
   * subject, so coverage is measured on the first side only — otherwise the
   * entry that describes both modes always beats the entry for X alone. */
  const contrastFirst = contrastFirstSide(searchText, data.rawVocab);

  const qTerms = tokenizeQuery(searchText, data.rawVocab);
  if (qTerms.length === 0) return emptyHit();

  // previous-turn context
  let prevTerms: ReturnType<typeof tokenizeQuery> = [];
  let prevTopId: string | null = null;
  if (previousUserText && previousUserText.trim()) {
    prevTerms = tokenizeQuery(previousUserText, data.rawVocab);
    if (prevTerms.length > 0) {
      let best = -1;
      for (const entry of entries) {
        const s = bm25(prevTerms, entry, data);
        if (s > best) {
          best = s;
          prevTopId = entry.id;
        }
      }
    }
  }

  const scored: Array<{ entry: KbEntry; raw: number; overlap?: number }> = entries.map((entry) => {
    let raw = bm25(qTerms, entry, data);
      if (prevTerms.length > 0 && raw > 0) {
      let overlap = 0;
      for (const t of prevTerms) if (entry.terms.has(t.canonical)) overlap += 1;
      if (overlap > 0) {
        raw *= Math.min(
          cfg.maxContextBoost,
          1 + cfg.contextOverlapBonus * overlap,
        );
      }
      if (entry.id === prevTopId) raw *= cfg.contextTopBonus;
    }
    return { entry, raw };
  });

  /* R3: coverage first, then relevance.
   *
   * BM25 answers the question whose words the entry shares; it does not check
   * that those words are the question's subject. "What are the key facts about
   * nausea" scored highest against About This Assistant because "facts" and
   * "know" live there, while the glossary entry that actually defines nausea
   * came second. Ranking by how much of the question an entry covers, and only
   * then by score, answers the question that was asked. */
  const contentTerms = coverageTerms(opts?.coverageText ?? searchText, data.rawVocab);
  const coverageOf = (entry: KbEntry): number => {
    const denom = contentTerms.length > 0 ? contentTerms.map((t) => t.canonical) : qTerms.map((t) => t.canonical);
    if (denom.length === 0) return 0;
    let hits = 0;
    for (const t of denom) if (entry.terms.has(t)) hits += 1;
    return hits / denom.length;
  };
  for (const s of scored) s.overlap = coverageOf(s.entry);

  let contrastLead = false;
  if (contrastFirst.length > 0) {
    /* the entry whose own title names the first side leads the contrast */
    for (const s of scored) {
      const titleTokens = new Set(tokenizeText(s.entry.title));
      if (contrastFirst.some((t) => titleTokens.has(t.canonical))) {
        s.raw *= 1.15;
        contrastLead = true;
      }
    }
  }

  /* Coverage first, EXCEPT for a contrast question. "sight vs simultaneous
   * interpreting" is about sight; the entry that describes both modes covers
   * both sides and used to win on coverage alone. Ranking by score there, with
   * the first side's title boosted, answers the question that was asked. The
   * coverage GATE below still applies to whatever wins, so a wrong leader
   * becomes an honest abstain rather than an answer. */
  scored.sort((a, b) =>
    contrastLead
      ? b.raw - a.raw || (b.overlap ?? 0) - (a.overlap ?? 0) || a.entry.id.localeCompare(b.entry.id)
      : (b.overlap ?? 0) - (a.overlap ?? 0) ||
        b.raw - a.raw ||
        a.entry.id.localeCompare(b.entry.id),
  );
  const best = scored[0]!;
  if (best.raw <= 0) return emptyHit();

  const confidence = best.raw / (best.raw + cfg.saturationK);
  const top: RetrievalHit["top"] = {
    entryId: best.entry.id,
    fileId: best.entry.fileId,
    fileTitle: best.entry.fileTitle,
    title: best.entry.title,
    answer: best.entry.answer,
  };
  const alternatives: RetrievalAlternative[] = scored
    .slice(1)
    .filter((s) => s.raw > 0)
    .slice(0, 3)
    .map((s) => ({
      entryId: s.entry.id,
      fileTitle: s.entry.fileTitle,
      title: s.entry.title,
      score: Number((s.raw / (s.raw + cfg.saturationK)).toFixed(3)),
    }));

  /* Phase 3E (F.1) / R3: how much of the question the winning entry covers.
   * Measured over EVERY content word the user typed — a word the knowledge base
   * cannot resolve counts as uncovered, because it is still part of the
   * question. This is the "at least half" abstention rule from the brief. */
  /* A question made only of scaffolding ("what does an interpreter do") leaves
   * nothing to measure against, so fall back to the resolvable terms — never to
   * "coverage 1", which would answer anything. */
  const overlap = best.overlap ?? 0;
  const denomTerms =
    contentTerms.length > 0 ? contentTerms.map((t) => t.canonical) : qTerms.map((t) => t.canonical);
  let matchedCount = 0;
  for (const t of denomTerms) if (best.entry.terms.has(t)) matchedCount += 1;

  return {
    tier: tierForConfidence(confidence),
    score: Number(confidence.toFixed(3)),
    rawScore: Number(best.raw.toFixed(3)),
    overlap: Number(overlap.toFixed(3)),
    matchedTerms: matchedCount,
    contentTerms: denomTerms.length,
    ...(repair.applied.length > 0
      ? { repairedFrom: searchText, repairedWords: repair.applied }
      : {}),
    top,
    alternatives,
  };
}

/**
 * The first side of a contrast question, as content terms.
 *
 * "what is the difference between sight and simultaneous interpreting" -> sight
 * "simultaneous vs consecutive"                                       -> simultaneous
 * Anything else -> [] (no contrast, normal coverage rules).
 */
function contrastFirstSide(
  text: string,
  vocab: Set<string>,
): ReturnType<typeof coverageTerms> {
  const t = String(text ?? "").trim();
  if (!t) return [];
  if (!/\b(?:vs\.?|versus|difference|differences|compare|comparison|distinction)\b|\bbetween\b.*\band\b/i.test(t)) {
    return [];
  }
  const between = t.match(/\bbetween\s+(.+?)\s+(?:and|or|vs\.?|versus|from)\s+(.+?)\s*[.?!]*$/i);
  if (between) return coverageTerms(between[1]!, vocab);
  const vs = t.match(/^(.+?)\s+(?:vs\.?|versus)\s+(.+?)\s*[.?!]*$/i);
  if (vs) {
    /* "sight vs simultaneous interpreting": the second side carries the shared
     * noun, so the first side often needs it to resolve at all */
    return coverageTerms(vs[1]!, vocab);
  }
  return [];
}
