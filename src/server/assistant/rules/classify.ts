import { assistantConfig } from "../config";
import { normalize, tokenize } from "./normalize";
import { subsequenceMatch } from "./fuzzy";
import { loadIntents, loadVocab, type IntentDef } from "./load";

/**
 * Intent classifier v1 (Phase 1, task 4): rules + keyword scoring + fuzzy.
 * All intents come from YAML data files; this module only scores them.
 *
 * Scoring per intent: each pattern that matches the input as an ordered
 * token subsequence adds exactPatternScore (all tokens exact) or
 * fuzzyPatternScore (some token fuzzy-matched). Top score wins (priority
 * breaks ties); below config.rules.minScore -> unknown.
 */

export type Classification = {
  intent: string;
  confidence: number;
  score: number;
  runnerUpScore: number;
  matchedPattern: string | null;
};

export type ClassifyOptions = {
  intents?: IntentDef[];
  /** precomputed normalized text (skips renormalizing) */
  normalized?: string;
};

export function classify(
  text: string,
  opts: ClassifyOptions = {},
): Classification {
  const cfg = assistantConfig.rules;
  const intents = opts.intents ?? loadIntents();
  const normalized = opts.normalized ?? normalize(text);
  const inputTokens = normalized ? normalized.split(" ") : [];

  let top: { id: string; score: number; priority: number; pattern: string | null } | null = null;
  let runnerUpScore = 0;

  for (const intent of intents) {
    if (intent.id === "unknown") continue;
    let score = 0;
    let bestPattern: string | null = null;
    for (const pattern of intent.patterns) {
      // tokenize() normalizes patterns the same way as input tokens
      // ("what's your name" -> "whats your name"), so exact hits stay exact.
      const patternTokens = tokenize(pattern);
      if (patternTokens.length === 0) continue;
      const m = subsequenceMatch(patternTokens, inputTokens, cfg.fuzzy);
      if (!m.matched) continue;
      const add = m.exact ? cfg.exactPatternScore : cfg.fuzzyPatternScore;
      if (score === 0 || add > 0) {
        // record the first/best matching pattern for debugging
        if (!bestPattern || add >= cfg.exactPatternScore) bestPattern = pattern;
      }
      score += add;
      if (score >= cfg.exactPatternScore * 3) break; // cap effort
    }
    if (score <= 0) continue;
    if (!top || score > top.score || (score === top.score && intent.priority > top.priority)) {
      if (top) runnerUpScore = Math.max(runnerUpScore, top.score);
      top = { id: intent.id, score, priority: intent.priority, pattern: bestPattern };
    } else {
      runnerUpScore = Math.max(runnerUpScore, score);
    }
  }

  if (!top || top.score < cfg.minScore) {
    return {
      intent: "unknown",
      confidence: 0.45,
      score: top?.score ?? 0,
      runnerUpScore,
      matchedPattern: null,
    };
  }

  // Confidence: strong unique exact match ~0.95; single fuzzy hit ~0.65.
  const strong = top.score >= cfg.exactPatternScore;
  const unique = top.score > runnerUpScore;
  const confidence = strong ? (unique ? 0.95 : 0.7) : unique ? 0.65 : 0.45;

  return {
    intent: top.id,
    confidence,
    score: top.score,
    runnerUpScore,
    matchedPattern: top.pattern,
  };
}

/** Convenience: classify a raw message and return normalized text too. */
export function classifyMessage(text: string): Classification & { normalized: string } {
  const normalized = normalize(text);
  return { ...classify(text, { normalized }), normalized };
}

/** Re-export for consumers that only need the token list. */
export { tokenize };
