/**
 * Knowledge retrieval (Phase 2, task 3): BM25 over weighted fields,
 * fuzzy typo resolution, synonym canonicalization, previous-turn context
 * boost, and score tiers (high / medium / low).
 */
import { assistantConfig } from "../config";
import { getKnowledge, type KbEntry } from "./loader";
import { tokenizeQuery } from "./tokenize";

const cfg = assistantConfig.knowledge;

export type RetrievalAlternative = {
  entryId: string;
  fileTitle: string;
  title: string;
  score: number;
};

export type RetrievalHit = {
  tier: "high" | "medium" | "low";
  /**
   * Phase 3E (F.1): share of the query's content words that the winning entry
   * actually contains (0..1). Used to abstain instead of answering sideways.
   */
  overlap: number;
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
    top: null,
    alternatives: [],
  };
}

function bm25(
  qTerms: ReturnType<typeof tokenizeQuery>,
  entry: KbEntry,
  data: ReturnType<typeof getKnowledge>,
): number {
  let score = 0;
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
  opts?: { excludeFileIds?: Set<string>; excludeEntryIds?: Set<string> },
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

  const qTerms = tokenizeQuery(query, data.rawVocab);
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

  const scored = entries.map((entry) => {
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

  scored.sort((a, b) => b.raw - a.raw || a.entry.id.localeCompare(b.entry.id));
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

  // Phase 3E (F.1): how much of the question the winning entry covers
  let matchedTerms = 0;
  for (const t of qTerms) {
    if (best.entry.terms.has(t.canonical)) matchedTerms += 1;
  }
  const overlap = qTerms.length === 0 ? 0 : matchedTerms / qTerms.length;

  return {
    tier: tierForConfidence(confidence),
    score: Number(confidence.toFixed(3)),
    rawScore: Number(best.raw.toFixed(3)),
    overlap: Number(overlap.toFixed(3)),
    top,
    alternatives,
  };
}
