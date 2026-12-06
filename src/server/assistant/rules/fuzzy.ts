/**
 * Fuzzy word matching (Phase 1, task 3).
 *
 * Distance = Damerau-Levenshtein (optimal string alignment): substitutions,
 * insertions, deletions AND adjacent transpositions each cost 1. Transposition
 * support matters: "waht" is distance 1 from "what" but distance 2 under
 * plain Levenshtein (two substitutions), which would reject the typo.
 *
 * A ratio guard (distance / longest-word length) blocks short-word false
 * positives: "bri" ~ "bro" is distance 1 but ratio 0.33 > 0.30 -> rejected.
 *
 * Phonetically-wrong spellings that no edit distance catches cheaply
 * ("gud" -> "good", "nite" -> "night") live in normalize.ts as a curated
 * MISSPELLINGS data map — the same thing every spell-checker ships with.
 */

export type FuzzyMatch = {
  matched: boolean;
  distance: number;
  ratio: number;
};

/**
 * Optimal string alignment (Damerau-Levenshtein restricted to adjacent
 * transpositions without repeated edits of the same substring).
 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const d: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );
  for (let i = 0; i <= m; i++) d[i]![0] = i;
  for (let j = 0; j <= n; j++) d[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        d[i - 1]![j]! + 1, // deletion
        d[i]![j - 1]! + 1, // insertion
        d[i - 1]![j - 1]! + cost, // substitution
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, d[i - 2]![j - 2]! + 1); // adjacent transposition
      }
      d[i]![j] = best;
    }
  }
  return d[m]![n]!;
}

export type FuzzyThresholds = {
  /** words shorter than this use maxDistanceShort (config: minWordLength) */
  minWordLength: number;
  maxDistanceShort: number;
  /** words >= minWordLength use maxDistanceLong */
  maxDistanceLong: number;
  /** reject matches whose distance/longest-length exceeds this */
  maxRatio: number;
};

/**
 * Repeat-extension for very short words: "hii" should match "hi" and
 * "heyy" should match "hey" (letter-run extension is allowed only when the
 * extra letters are a run of the previous character), while "his" must NOT
 * match "hi" and "you" must NOT match "yo". This keeps the ratio guard
 * effective for 2-letter words, which a plain distance-1 rule would break.
 */
function repeatExtension(pattern: string, word: string): boolean {
  if (pattern.length > 2) return false;
  if (word.length <= pattern.length) return false;
  if (!word.startsWith(pattern)) return false;
  const rest = word.slice(pattern.length);
  const last = pattern[pattern.length - 1]!;
  for (const ch of rest) {
    if (ch !== last) return false;
  }
  return true;
}

/**
 * Does `word` (input token) match `pattern` (vocabulary term)?
 * Word must be at least as long as the pattern; shorter is always rejected
 * (matches only pattern-vs-input, where input is longer — vocabulary lookup
 * also caps word length to pattern length + 2 so "elephant" never eats "help").
 */
export function fuzzyMatch(
  pattern: string,
  word: string,
  thresholds: FuzzyThresholds,
): boolean {
  if (pattern === word) return true;
  if (word.length < pattern.length) return false;
  if (repeatExtension(pattern, word)) return true;

  /* Phase 5: short pattern tokens carry too little signal to fuzz freely.
   * "dose" fuzzing to "does" turned "how much does it cost" into a medicine
   * question. 4-letter patterns may take ONE substitution ("what" ~ "whst"),
   * 3 letters or fewer must be exact or a plain elongation ("hi" <- "hii"). */
  if (pattern.length <= 3) return false;

  const distance = editDistance(pattern, word);
  if (pattern.length === 4) {
    if (distance > 1) return false;
    /* A swap of the last two letters is almost always a different word
     * ("dose" / "does", "from" / "form"), while a swap in the middle is the
     * classic typo ("waht" / "what"). Only the middle swap passes. */
    const lastTwoSwap =
      pattern.slice(0, 2) === word.slice(0, 2) &&
      pattern[2] === word[3] &&
      pattern[3] === word[2];
    if (lastTwoSwap) return false;
  }
  const maxDistance =
    pattern.length < thresholds.minWordLength
      ? thresholds.maxDistanceShort
      : thresholds.maxDistanceLong;
  const ratio = distance / Math.max(pattern.length, word.length);
  return distance <= maxDistance && ratio <= thresholds.maxRatio;
}

export type VocabMatch = {
  term: string;
  distance: number;
  ratio: number;
};

/**
 * Best vocabulary match for an unknown word, or null when nothing is close
 * enough (thresholds identical to fuzzyMatch). Used for typo reports and
 * vocabulary construction.
 */
export function bestVocabMatch(
  word: string,
  vocab: ReadonlySet<string>,
  thresholds: FuzzyThresholds,
): VocabMatch | null {
  if (word.length === 0) return null;
  let best: VocabMatch | null = null;

  for (const term of vocab) {
    if (term === word) {
      return { term, distance: 0, ratio: 0 };
    }
    // repeat-extension (hii -> hi) applies before the length-difference cap
    if (repeatExtension(term, word)) {
      const distance = editDistance(term, word);
      if (best === null || distance < best.distance) {
        best = { term, distance, ratio: distance / word.length };
      }
      continue;
    }
    // Cap length difference so "elephant" can't match "help".
    if (term.length - word.length > 2) continue;
    if (word.length - term.length > 2) continue;
    const distance = editDistance(term, word);
    const ratio = distance / Math.max(term.length, word.length);
    const maxDistance =
      term.length < thresholds.minWordLength
        ? thresholds.maxDistanceShort
        : thresholds.maxDistanceLong;
    if (distance > maxDistance || ratio > thresholds.maxRatio) continue;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && term.length < best.term.length)
    ) {
      best = { term, distance, ratio };
    }
  }
  return best;
}

export type SubsequenceMatch = {
  matched: boolean;
  exact: boolean;
  /** every pattern token matched exactly */
  allExact: boolean;
  /** every pattern token matched (exact or fuzzy) */
  allFuzzy: boolean;
};

/**
 * Pattern matcher: pattern tokens must appear IN ORDER in the input tokens.
 * A pattern token may skip over unmatched input tokens (filler words) and
 * may match fuzzily within the threshold.
 */
export function subsequenceMatch(
  pattern: string[],
  input: string[],
  thresholds: FuzzyThresholds,
): SubsequenceMatch {
  if (pattern.length === 0) {
    return { matched: false, exact: false, allExact: false, allFuzzy: false };
  }
  let idx = 0;
  let allExact = true;
  for (const p of pattern) {
    let found = false;
    let exact = false;
    for (let i = idx; i < input.length; i++) {
      if (input[i] === p) {
        found = true;
        exact = true;
        idx = i + 1;
        break;
      }
    }
    if (!found) {
      for (let i = idx; i < input.length; i++) {
        if (fuzzyMatch(p, input[i]!, thresholds)) {
          found = true;
          exact = false;
          idx = i + 1;
          break;
        }
      }
    }
    if (!found) {
      return { matched: false, exact: false, allExact: false, allFuzzy: false };
    }
    if (!exact) allExact = false;
  }
  const exact = allExact;
  return {
    matched: true,
    exact,
    allExact,
    allFuzzy: true, // reached only when every token matched
  };
}
