import { assistantConfig } from "../config";
import { normalize, tokenize } from "./normalize";
import { subsequenceMatch } from "./fuzzy";
import { isGibberish } from "./gibberish";
import { predictIntent } from "../nlu/model";
import { romanize } from "../nlu/romanized";
import {
  loadComplaintLexicon,
  loadIntents,
  loadVocab,
  type IntentDef,
} from "./load";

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
  /** Phase 4: top-2 intent ids when both are plausible but below threshold */
  clarify?: [string, string];
  /** Phase 4: which layer decided — rules (default) or the statistical model */
  source?: "rules" | "stat";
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
  const primary = scoreAll(text, opts, opts.normalized);
  if (opts.normalized) return primary;
  /* R4: a romanized Bengali/Hindi message is scored twice — once as typed (so
   * the romanized EXAMPLES in the data files hit) and once translated into the
   * English the English patterns are written in. The better score wins; a tie
   * goes to the message as typed. Nothing about the English path changes. */
  const roman = romanize(text);
  if (!roman.rewrote) return primary;
  const translated = scoreAll(text, opts, normalize(roman.text));
  const better =
    translated.score > primary.score ||
    (translated.score === primary.score &&
      translated.intent !== "unknown" &&
      primary.intent === "unknown");
  return better ? translated : primary;
}

function scoreAll(
  text: string,
  opts: ClassifyOptions,
  normalizedOverride?: string,
): Classification {
  const cfg = assistantConfig.rules;
  const intents = opts.intents ?? loadIntents();
  const normalized = normalizedOverride ?? normalize(text);
  const inputTokens = normalized ? normalized.split(" ") : [];

  let top: { id: string; score: number; priority: number; pattern: string | null; tokens: number } | null = null;
  let runnerUpScore = 0;

  for (const intent of intents) {
    if (intent.id === "unknown") continue;
    let score = 0;
    let bestPattern: string | null = null;
    /* R4: how many tokens the best-matching pattern had. Used only to break
     * ties — "namaste aap kaise hain" hits both a 1-word greeting example and a
     * 3-word how-are-you example, and the longer, more specific one is right. */
    let bestTokens = 0;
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
      if (patternTokens.length > bestTokens) bestTokens = patternTokens.length;
      score += add;
      if (score >= cfg.exactPatternScore * 3) break; // cap effort
    }
    if (score <= 0) continue;
    const beats =
      !top ||
      score > top.score ||
      (score === top.score &&
        (bestTokens > top.tokens ||
          (bestTokens === top.tokens && intent.priority > top.priority)));
    if (beats) {
      if (top) runnerUpScore = Math.max(runnerUpScore, top.score);
      top = { id: intent.id, score, priority: intent.priority, pattern: bestPattern, tokens: bestTokens };
    } else {
      runnerUpScore = Math.max(runnerUpScore, score);
    }
  }

  /* Phase 3B (fix 3): complaint cues win even with no pattern score
   * ("wtf", "mf", ... score 0) — never for insult_frustration. */
  const cues = complaintCues(text, normalized);
  const trigger = complaintTrigger(text, normalized);

  if (!top || top.score < cfg.minScore) {
    if (trigger) {
      return {
        intent: "complaint",
        confidence: 0.95,
        score: top?.score ?? 0,
        runnerUpScore,
        matchedPattern: "complaint-lexicon",
        source: "rules" as const,
      };
    }
    // Phase 4: rules have no confident answer — consult the local
    // statistical classifier (second opinion) before giving up.
    return statFallback(text, top?.score ?? 0, runnerUpScore);
  }

  // Confidence: strong unique exact match ~0.95; single fuzzy hit ~0.65.
  const strong = top.score >= cfg.exactPatternScore;
  const unique = top.score > runnerUpScore;
  const confidence = strong ? (unique ? 0.95 : 0.7) : unique ? 0.65 : 0.45;

  const result = {
    intent: top.id,
    confidence,
    score: top.score,
    runnerUpScore,
    matchedPattern: top.pattern,
  };

  /* Phase 3B (fix 3): complaint beats greeting/smalltalk/unknown — but
   * never replaces the stronger insult_frustration intent (handoff streak). */
  if (trigger && top.id !== "insult_frustration") {
    return { ...result, intent: "complaint", confidence: 0.95, matchedPattern: "complaint-lexicon" };
  }
  if (
    cues.loose &&
    (top.id === "greeting" || top.id === "smalltalk_slang")
  ) {
    return { ...result, intent: "complaint", confidence: 0.9, matchedPattern: "complaint-guard" };
  }
  // Phase 4: exact high-confidence rules win (spec) — but a FUZZY rule hit
  // gets the classifier's second opinion: a confident, differing statistical
  // answer overrides it; otherwise the fuzzy rule result stands.
  if (!strong) {
    const promoted = statPromote(text, top.score, runnerUpScore);
    if (promoted) return promoted;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Phase 4: statistical second opinion (rules first, classifier rest)  */
/* ------------------------------------------------------------------ */

/**
 * Called only when the rules are below minScore (and no complaint cue).
 *  - gibberish  -> plain unknown (acceptance: no false-positive intents)
 *  - top1 >= nluMinProb (and not the unknown class) -> promote
 *  - top-2 both plausible but below threshold -> unknown + clarify pair
 *  - otherwise -> plain unknown (retrieval path stays intact)
 */
/**
 * Phase 3E/5: a farewell needs a farewell word.
 * The statistical model learned "goodbye" from "see you tomorrow" and therefore
 * called a bare "tomorrow" a goodbye (0.87) — which kills a booking when the
 * user answers the date question. A goodbye prediction is only accepted when
 * the message actually says goodbye.
 */
const FAREWELL_CUE =
  /\b(?:bye|byes|goodbye|good ?night|goodnight|night|cya|ttyl|cheers|farewell|see (?:you|ya)|talk (?:to you )?(?:later|soon|tomorrow)|catch you later|take care|later|gotta go|i'?m off)\b/i;

function farewellPlausible(text: string): boolean {
  return FAREWELL_CUE.test(text.toLowerCase());
}

function statFallback(
  text: string,
  score: number,
  runnerUpScore: number,
): Classification {
  const base = { score, runnerUpScore, source: "stat" as const };
  if (isGibberish(text)) {
    return {
      ...base,
      intent: "unknown",
      confidence: 0.45,
      matchedPattern: null,
      source: "rules" as const,
    };
  }
  const pred = predictIntent(text);
  if (!pred) {
    return { ...base, intent: "unknown", confidence: 0.45, matchedPattern: null };
  }
  const cfg = assistantConfig.rules;
  const first = pred.top[0]!;
  const second = pred.top[1];
  const unknownProb = pred.top.find((p) => p.intent === "unknown")?.prob ?? 0;

  if (first.intent !== "unknown" && first.prob >= cfg.nluMinProb) {
    if (first.intent === "goodbye_goodnight" && !farewellPlausible(text)) {
      // "tomorrow" / "next week" are dates, not goodbyes
      return { ...base, intent: "unknown", confidence: 0.45, matchedPattern: null };
    }
    return {
      intent: first.intent,
      confidence: Math.round(first.prob * 100) / 100,
      score,
      runnerUpScore,
      matchedPattern: "stat-classifier",
      source: "stat",
    };
  }
  if (
    first.intent !== "unknown" &&
    first.prob >= cfg.nluClarifyMinProb &&
    second &&
    second.intent !== "unknown" &&
    second.prob >= cfg.nluClarifyMinProb &&
    unknownProb <= cfg.nluMaxUnknownProb
  ) {
    return {
      intent: "unknown",
      confidence: 0.45,
      score,
      runnerUpScore,
      matchedPattern: "stat-clarify",
      clarify: [first.intent, second.intent],
      source: "stat",
    };
  }
  return { ...base, intent: "unknown", confidence: 0.45, matchedPattern: null };
}

/**
 * Phase 4: second opinion on FUZZY rule hits. Returns a promotion only when
 * the model is confident (>= nluMinProb) about a non-unknown intent;
 * gibberish and uncertainty return null so the rules result stands.
 */
function statPromote(
  text: string,
  score: number,
  runnerUpScore: number,
): Classification | null {
  if (isGibberish(text)) return null;
  const pred = predictIntent(text);
  if (!pred) return null;
  const cfg = assistantConfig.rules;
  const first = pred.top[0]!;
  if (first.intent !== "unknown" && first.prob >= cfg.nluMinProb) {
    return {
      intent: first.intent,
      confidence: Math.round(first.prob * 100) / 100,
      score,
      runnerUpScore,
      matchedPattern: "stat-classifier",
      source: "stat",
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Phase 3B (fix 3): complaint / frustration detection                */
/* ------------------------------------------------------------------ */

/** Casual address words that turn a bare "what" into a complaint. */
const CASUAL_ADDRESS = /\b(bro|yo|dude|mate|fam|man)\b/;

/**
 * Strong = lexicon word/phrase or repeated punctuation.
 * Loose = strong OR a standalone "what" (blocks greeting/smalltalk).
 */
export function complaintCues(
  raw: string,
  normalized: string,
): { strong: boolean; loose: boolean } {
  const lex = loadComplaintLexicon();
  const tokens = normalized ? normalized.split(" ") : [];
  const wordHit = lex.words.some((w) => tokens.includes(tokenize(w).join(" ")));
  const phraseHit = lex.phrases.some((p) => {
    const np = tokenize(p).join(" ");
    return np && normalized.includes(np);
  });
  const repeatedPunct = /([!?])\1+/.test(raw);
  const strong = wordHit || phraseHit || repeatedPunct;
  // bare "what" as a complaint cue — but "what's up"/"what up" is a greeting
  const standaloneWhat = /\bwhat\b(?!\s*(?:up|s|can|do|does|is|are|about|if|time|kind|type|way|to|you|we|they|this|that|a|an|the|for|on|in|with|languages?|voxrelay|interpret\w*))\b/.test(
    normalized,
  );
  return { strong, loose: strong || standaloneWhat };
}

/** Full trigger: complaint intent fires regardless of the scored top. */
export function complaintTrigger(raw: string, normalized: string): boolean {
  const { strong, loose } = complaintCues(raw, normalized);
  if (strong) return true;
  // "bro what" — casual address + bare "what"
  if (loose && CASUAL_ADDRESS.test(normalized)) return true;
  return false;
}

/** Convenience: classify a raw message and return normalized text too. */
export function classifyMessage(text: string): Classification & { normalized: string } {
  const normalized = normalize(text);
  return { ...classify(text, { normalized }), normalized };
}

/** Re-export for consumers that only need the token list. */
export { tokenize };
