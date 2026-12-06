/**
 * Text normalization for the rules engine (Phase 1, task 2).
 * Deterministic, no network, no LLM.
 *
 * Pipeline: lowercase -> strip punctuation -> expand slang/abbreviations
 * (whole tokens only) -> collapse repeated letters (runs of 3+ -> 1,
 * so "heyyy" -> "hey") -> collapse whitespace.
 */

/** Whole-token slang/abbreviation expansions (owner-specified list + nite). */
const EXPANSIONS: Record<string, string> = {
  u: "you",
  ur: "your",
  urs: "yours",
  pls: "please",
  plz: "please",
  thx: "thanks",
  ty: "thanks",
  wat: "what",
  wats: "what",
  whats: "what",
  wanna: "want to",
  gonna: "going to",
  nite: "night",
  // "what'up" loses its apostrophe and has no s -> whatup
  whatup: "whatsup",
  sheeesh: "sheesh",
  ayyy: "ayy",
};

/** Casual-tone markers used to pick casual vs formal reply variants. */
const CASUAL_MARKERS = new Set([
  "bro",
  "dude",
  "yo",
  "hey",
  "ya",
  "yep",
  "nah",
  "gonna",
  "wanna",
  "ur",
  "u",
  "thx",
  "lol",
  "omg",
  "btw",
  "whatsup",
  "sup",
  "kinda",
  "sorta",
  // Phase 3B (fix 11): casual acknowledgments
  "ok",
  "okay",
  "thanks",
  "cool",
  "yeah",
  "plz",
  "pls",
]);

/** Lowercase, strip punctuation (apostrophes included), collapse spaces. */
export function basicNormalize(text: string): string {
  return text
    .toLowerCase()
    /* Phase 5: "sick of this" is an idiom, not an illness. */
    .replace(/\bsick\s+(?:and\s+)?(?:tired\s+)?of\b/g, "tired of")
    /* Phase 5: "no-show" is a booking term, not the word "no" — keep it as one
     * token so "what is a no-show" reaches the knowledge base instead of the
     * negative intent. */
    .replace(/\bno[-\s]?shows?\b/g, (m) => (m.endsWith("s") ? "noshows" : "noshow"))
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Collapse runs of the same letter of length >= 3 down to one ("heyyy" -> "hey"). */
export function collapseRepeatedLetters(token: string): string {
  return token.replace(/(.)\1{2,}/g, "$1");
}

/** Expand whole-token slang/abbreviations (multi-word results allowed). */
export function expandSlang(token: string): string {
  return EXPANSIONS[token] ?? token;
}

/**
 * Curated common misspellings (like any spell-checker dictionary).
 * Phonetic typos are beyond cheap edit distance: gud->good is distance 2,
 * nite->night is distance 3 (nite already lives in EXPANSIONS above).
 * Structural typos (waht, bokking, interpertation) are handled by fuzzy.ts.
 */
const MISSPELLINGS: Record<string, string> = {
  gud: "good",
  thanx: "thanks",
  thnx: "thanks",
  tmrw: "tomorrow",
};

/** Full normalization to a space-joined token string. */
export function normalize(text: string): string {
  const basic = basicNormalize(text);
  if (!basic) return "";
  const tokens = basic.split(" ").map((t) => {
    // expand FIRST (so elongated keys like "sheeesh" are found), then collapse
    // runs of 3+ on every resulting word ("heyyy" -> "hey").
    const expanded = expandSlang(t);
    return expanded
      .split(" ")
      .map((w) => {
        const c = collapseRepeatedLetters(w);
        return MISSPELLINGS[c] ?? c;
      })
      .join(" ");
  });
  return tokens.join(" ").replace(/\s+/g, " ").trim();
}

/** Normalize and split into tokens. */
export function tokenize(text: string): string[] {
  const n = normalize(text);
  return n ? n.split(" ") : [];
}

/** Casual if any casual marker token is present (default: formal). */
export function detectTone(normalizedText: string): "casual" | "formal" {
  const tokens = normalizedText.split(" ").filter(Boolean);
  return tokens.some((t) => CASUAL_MARKERS.has(t)) ? "casual" : "formal";
}
