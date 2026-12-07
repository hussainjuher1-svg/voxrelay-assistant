import { detectScript, localeForScript, romanize } from "../nlu/romanized";

export type Language = "en" | "bn" | "hi" | "ar";

/**
 * §6.1 + Phase 4 (task 4): lightweight language detection.
 * 1. Unicode script: Bengali (U+0980–U+09FF) -> bn, Devanagari
 *    (U+0900–U+097F) -> hi, Arabic (U+0600–U+06FF, U+0750–U+077F) -> ar.
 *    Majority script wins on mixed input.
 * 2. Latin-only input: common romanized Bengali/Hindi words
 *    ("kemon acho", "namaste") -> bn/hi; otherwise en.
 */

/** Romanized common words — Bengali (distinctive tokens only). */
const ROMANIZED_BN = new Set([
  "kemon", "acho", "obostha", "dhonnobad", "khobor", "bhalo", "lagbe",
  "korbo", "koro", "namaskar", "shubho", "biday", "ki", "ache", "achis",
  "parbo", "chai", "dorkar", "bhuiyan", "kirobor",
]);

/** Romanized common words — Hindi/Urdu. */
const ROMANIZED_HI = new Set([
  "namaste", "namaskar", "kaise", "kya", "haal", "dhanyavad", "dhanyavaad",
  "theek", "thik", "bhai", "hai", "karo", "karna", "chahiye", "shukriya",
  "kaisa", "kaisi", "madad",
]);

const WORD = /[\p{L}\p{N}]+/gu;

/** All romanized common words — shared with the gibberish gate so that
 * "kemon acho" / "namaste" are never treated as junk. */
export const ROMANIZED_WORDS: Set<string> = new Set([
  ...ROMANIZED_BN,
  ...ROMANIZED_HI,
]);

/**
 * R4: script detection moved to nlu/romanized.ts (Bengali, Devanagari, Arabic),
 * and romanized Bengali/Hindi is decided by the data files rather than by the
 * word lists that used to live here.
 */
export function detectLanguage(text: string): Language {
  const script = detectScript(text);
  const byScript = localeForScript(script);
  if (byScript === "bn" || byScript === "hi" || byScript === "ar") return byScript;
  const roman = romanize(text);
  if (roman.locale) return roman.locale;
  return "en";
}

function legacyDetectLanguage(text: string): Language {
  let bn = 0;
  let hi = 0;
  let ar = 0;
  let latin = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    // Bengali block U+0980–U+09FF
    if (cp >= 0x0980 && cp <= 0x09ff) bn++;
    // Devanagari block U+0900–U+097F
    else if (cp >= 0x0900 && cp <= 0x097f) hi++;
    // Arabic blocks U+0600–U+06FF, U+0750–U+077F
    else if ((cp >= 0x0600 && cp <= 0x06ff) || (cp >= 0x0750 && cp <= 0x077f))
      ar++;
    // Basic Latin letters
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) latin++;
  }

  if (bn > 0 || hi > 0 || ar > 0) {
    // script wins; ties -> bn (owner's primary audience), then hi, then ar
    if (bn >= hi && bn >= ar) return "bn";
    if (hi >= bn && hi >= ar) return "hi";
    return "ar";
  }

  // Latin-only: romanized common words
  const tokens = text.toLowerCase().match(WORD) ?? [];
  let bnHits = 0;
  let hiHits = 0;
  for (const t of tokens) {
    if (ROMANIZED_BN.has(t)) bnHits++;
    if (ROMANIZED_HI.has(t)) hiHits++;
  }
  if (bnHits > 0 && bnHits >= hiHits) return "bn";
  if (hiHits > 0) return "hi";
  void latin;
  return "en";
}

export function localeName(locale: string | null | undefined): string {
  switch (locale) {
    case "bn":
      return "Bengali";
    case "hi":
      return "Hindi";
    case "ar":
      return "Arabic";
    default:
      return "English";
  }
}
