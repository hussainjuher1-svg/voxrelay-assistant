/**
 * Phase 3E (§B false-positive guard, §C pair parsing, §A status wording).
 *
 * Turns free text into a language pair using the registry in
 * data/languages.yaml. Nothing here holds a language name.
 *
 * Accepted shapes (direction is irrelevant — the pair is unordered):
 *   "English and French"  "Eng and Bangle"   "English to Bengali"
 *   "Bengali-English"     "Bengali/English"  "Bengali & English"
 *   "English with Bengali" "English <-> Bengali"
 *   one language (+ the default from config), or both inside a longer
 *   sentence that also carries other slots ("bengali to english tomorrow 3pm").
 */
import { assistantConfig } from "../config";
import {
  CONFIDENCE_ACCEPT,
  allLanguages,
  displayName,
  resolveLanguage,
  type LanguageEntry,
  type LanguageStatus,
} from "./languages";

export type LanguageSide = {
  entry: LanguageEntry;
  label: string;
  via: "exact" | "prefix" | "phonetic" | "jaro";
  confidence: number;
  raw: string;
};

export type PairOutcome = {
  kind: "pair";
  first: LanguageSide;
  second: LanguageSide;
  /** "English to Bengali (বাংলা)" — the value stored in the slot */
  value: string;
  /** worst status of the two sides */
  status: LanguageStatus;
  /** english names of the sides we would need to request */
  onRequest: string[];
  confidence: number;
  /** true when one side came from config.booking.defaultLanguage */
  defaultUsed: boolean;
  echo: string;
};

export type PairResult =
  | PairOutcome
  | { kind: "same"; entry: LanguageEntry; raw: string }
  | { kind: "ambiguous"; candidates: LanguageEntry[]; raw: string }
  | { kind: "unknown"; raw: string }
  | { kind: "none" };

/** Cue words that allow a language name to be read out of free text. */
const LANGUAGE_CUE =
  /\b(?:languages?|interpreters?|interpreting|speak|speaks|speaking|fluent|translators?|translating|translate)\b|\b(?:in|into)\s+[\p{L}][\p{L}-]+/iu;

/** Words that look like a pair partner but are not languages. */
const NOT_A_LANGUAGE = new Set([
  "a", "an", "the", "my", "our", "your", "his", "her", "their", "this", "that",
  "one", "need", "needs", "want", "wants", "get", "find", "hire", "request",
  "book", "booking", "looking", "professional", "certified", "qualified",
  "good", "best", "same", "no", "yes", "please", "someone", "somebody", "both",
  "today", "tomorrow", "morning", "afternoon", "evening", "video", "phone",
  "clinic", "hospital", "telehealth", "onsite", "site", "hour", "hours",
  "minute", "minutes", "day", "days", "week", "weeks", "skip", "person",
  "people", "team", "human", "help", "urgent", "asap", "now", "later", "me",
  "him", "us", "them", "and", "to", "with", "for", "in", "on", "at", "session",
  "interpreter", "interpreters", "interpreting", "translation", "translator",
  "translators", "language", "languages", "speaking", "speak", "someone",
  "available", "confirm", "confirmed", "request", "requesting", "send",
  /* R6.1: the misspellings people actually type for "interpreter" used to be
   * read as language names ("I don't know Interpriter as an interpreting
   * language"), and the romanized Bengali date words were read the same way
   * ("20 tarik" -> "I don't know Tarik"). */
  "interpriter", "interpretor", "interprater", "interpeter", "interprtor",
  "translater", "interp", "intp", "lang", "lan", "langauge",
  "kal", "kaal", "agam", "agamkal", "tarik", "tarikh", "tariq", "aaj", "aj",
  "porshu", "parshu", "sokal", "bikal", "raat", "din", "ghonta", "minute",
  "jan", "january", "feb", "february", "mar", "march", "apr", "april", "may",
  "jun", "june", "jul", "july", "aug", "august", "sep", "sept", "september",
  "oct", "october", "nov", "november", "dec", "december",
  "mon", "monday", "tue", "tuesday", "wed", "wednesday", "thu", "thursday",
  "fri", "friday", "sat", "saturday", "sun", "sunday",
  /* Phase 5: the verb in front of "interpreter" is not a language name */
  "do", "does", "did", "you", "we", "they", "i", "support", "supports",
  "offer", "offers", "cover", "covers", "provide", "provides", "arrange",
  "available", "supported", "need", "needs", "use", "using", "hire",
  "why", "how", "when", "where", "what", "which", "who", "if", "and", "or",
  /* Phase 5: romanized South-Asian function words are not language names
   * ("amar ekjon interpreter lagbe" asked for one, it did not name "Ekjon"). */
  "ekjon", "ekta", "ek", "amar", "amake", "ami", "apni", "apnar", "lagbe",
  "lagbo", "dorkar", "chai", "chaiy", "koro", "korte", "kotha", "bolun",
  "kal", "aj", "dupure", "bikal", "somoy", "tar", "ami", "please", "kindly",
]);

function cap(s: string): string {
  return s.length ? s[0]!.toUpperCase() + s.slice(1) : s;
}

function isLatin(s: string): boolean {
  return /^[\p{Script=Latin}\s'.-]+$/u.test(s);
}

/** "English", "Bengali (বাংলা)" — what the booking summary shows. */
export function pairLabel(entry: LanguageEntry): string {
  const endonym = entry.endonym?.trim() ?? "";
  if (!endonym || endonym.toLowerCase() === entry.english_name.toLowerCase()) {
    return entry.english_name;
  }
  // native-script endonyms are useful on the booking; Latin ones duplicate
  return isLatin(endonym) ? entry.english_name : displayName(entry);
}

type Mention = LanguageSide & { start: number; end: number };

/**
 * All language mentions in `text`, longest window first so "haitian creole"
 * and "mandarin chinese" beat their single-word parts.
 */
export function findLanguageMentions(text: string): Mention[] {
  const cleaned = String(text ?? "")
    .replace(/[.,;:!?"“”()[\]{}*_|/\\+]+/g, " ")
    // "Bengali-English" / "<->" / "X/Y" are separators, not part of a name
    .replace(/\s*<->\s*/g, " ")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return [];
  const tokens = cleaned.split(" ");
  const mentions: Mention[] = [];
  const consumed = new Array<boolean>(tokens.length).fill(false);

  for (let size = 3; size >= 1; size--) {
    for (let i = 0; i + size <= tokens.length; i++) {
      if (consumed.slice(i, i + size).some(Boolean)) continue;
      const phrase = tokens.slice(i, i + size).join(" ");
      // single tokens must not be ordinary words
      if (size === 1) {
        const t = phrase.toLowerCase().replace(/[^a-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u06ff\u0900-\u0dff\u0e00-\u0eff\u1000-\u109f\u10a0-\u10ff\u1200-\u137f\u1780-\u17ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g, "");
        if (!t) continue;
        /* R11: an ordinary English word is never a language, including on the
         * phonetic path. "no i need that" was read as a request for Thai —
         * "that" is one substitution from "thai" at 0.94 confidence — and the
         * booking summary said "French and Thai (ไทย)". */
        if (NOT_A_LANGUAGE.has(t)) continue;
      }
      const m = resolveLanguage(phrase, { prefix: size === 1 });
      if (m.kind === "hit") {
        mentions.push({
          entry: m.entry,
          label: pairLabel(m.entry),
          via: m.via,
          confidence: m.confidence,
          raw: phrase,
          start: i,
          end: i + size,
        });
        for (let k = i; k < i + size; k++) consumed[k] = true;
      } else if (m.kind === "ambiguous" && size === 1) {
        // remember the first ambiguous mention — the caller asks
        mentions.push({
          entry: m.candidates[0]!,
          label: pairLabel(m.candidates[0]!),
          via: "phonetic",
          confidence: 0.5,
          raw: phrase,
          start: i,
          end: i + size,
        });
        for (let k = i; k < i + size; k++) consumed[k] = true;
      }
    }
  }
  return mentions.sort((a, b) => a.start - b.start);
}

/** Does the message contain a hint that a language is being discussed? */
export function hasLanguageCue(text: string): boolean {
  if (LANGUAGE_CUE.test(text)) return true;
  // "X and Y" / "X to Y" — two language names joined by a separator
  if (!/\b(?:and|to|with|vs|versus|or)\b|&|<->|\//i.test(text)) return false;
  return findLanguageMentions(text).length >= 2;
}

/** A word that is positioned like a language but is not in the registry. */
/** A word that can never be the language: booking nouns, date words, numbers. */
function isReservedCandidate(word: string): boolean {
  const w = word.toLowerCase().replace(/[^\p{L}\p{N}-]+/gu, "");
  if (!w) return true;
  if (NOT_A_LANGUAGE.has(w)) return true;
  if (/^\d+$/.test(w)) return true;
  return false;
}

function unknownLanguageCandidate(text: string): string | null {
  const cleaned = String(text ?? "").replace(/[^\p{L}\p{N}\s-]+/gu, " ").replace(/\s+/g, " ").trim();
  const before = cleaned.match(
    /\b([\p{L}][\p{L}-]{2,})\s+(?:on-?site\s+|phone\s+|video\s+)?(?:interpreters?|interpreting|translation|languages?)\b/iu,
  );
  if (before && before[1] && !isReservedCandidate(before[1])) {
    return cap(before[1]);
  }
  const after = cleaned.match(
    /\b(?:in|into|language:?|speaks?)\s+([\p{L}][\p{L}-]{2,})\b/iu,
  );
  if (after && after[1] && !isReservedCandidate(after[1])) {
    return cap(after[1]);
  }
  return null;
}

/**
 * Resolve a whole message to a pair (§C).
 * `requireCue` = true outside the language slot, which is what stops
 * "english breakfast" / "i sell bangle" / "french fries" from booking a
 * language.
 */
export function resolveLanguagePair(
  text: string,
  opts: { requireCue?: boolean } = {},
): PairResult {
  const mentions = findLanguageMentions(text);
  if (mentions.length === 0) {
    if (opts.requireCue !== false) {
      // no language at all: is there a word sitting where a language should be?
      const cand = unknownLanguageCandidate(text);
      if (cand && hasLanguageCue(text)) return { kind: "unknown", raw: cand };
      return { kind: "none" };
    }
    const cand = unknownLanguageCandidate(text);
    return cand ? { kind: "unknown", raw: cand } : { kind: "none" };
  }

  if (opts.requireCue && !hasLanguageCue(text) && mentions.length < 2) {
    return { kind: "none" };
  }

  // A mention we are not sure about is always confirmed, never silently
  // accepted (§B: "never silently accept a low-confidence match").
  const weak = mentions.find((m) => m.confidence < CONFIDENCE_ACCEPT);
  if (weak) {
    const m = resolveLanguage(weak.raw);
    if (m.kind === "ambiguous") {
      return { kind: "ambiguous", candidates: m.candidates, raw: weak.raw };
    }
    if (m.kind === "hit" && m.confidence < CONFIDENCE_ACCEPT) {
      return { kind: "ambiguous", candidates: [m.entry], raw: weak.raw };
    }
  }

  const first = mentions[0]!;
  const second = mentions[1];

  // "Klingon to English": one known side, one word sitting in language
  // position -> say we don't know it instead of quietly using the default
  if (!second) {
    const partner = unknownPairPartner(text, mentions[0]!);
    if (partner) return { kind: "unknown", raw: partner };
  }

  if (second && second.entry.code === first.entry.code) {
    return { kind: "same", entry: first.entry, raw: first.raw };
  }

  if (second) {
    return buildPair(first, second, false);
  }

  // one language + the configured default (or the other confirmed language)
  const def = defaultLanguage();
  if (def && def.code === first.entry.code) {
    const partner = otherSupported(def);
    if (!partner) return { kind: "none" };
    return buildPair(
      { ...first, entry: def },
      { entry: partner, label: pairLabel(partner), via: "exact", confidence: 1, raw: partner.english_name },
      true,
    );
  }
  if (!def) {
    // no default configured: the single language is a request, ask for the other
    return { kind: "unknown", raw: first.raw };
  }
  return buildPair(first, {
    entry: def,
    label: pairLabel(def),
    via: "exact",
    confidence: 1,
    raw: def.english_name,
  }, true);
}

/**
 * The word on the other side of a pair separator ("Klingon to English").
 * Returns null when that side is already a resolved language or an ordinary
 * word ("English to clinic").
 */
function unknownPairPartner(text: string, mention: Mention): string | null {
  const tokens = String(text ?? "")
    .replace(/[.,;:!?"“”()[\]{}*_|/\\+]+/g, " ")
    .replace(/\s*<->\s*/g, " ")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const SEPARATORS = new Set(["to", "and", "with", "vs", "versus", "or", "into", "&", "then", "for"]);
  for (let i = 0; i < tokens.length; i++) {
    if (!SEPARATORS.has(tokens[i]!.toLowerCase())) continue;
    for (const j of [i - 1, i + 1]) {
      const word = tokens[j];
      if (!word) continue;
      const lower = word.toLowerCase().replace(/[^a-z]/g, "");
      if (!lower || lower.length < 3) continue;
      if (isReservedCandidate(lower)) continue;
      if (resolveLanguage(word).kind !== "miss") continue;
      // adjacent to the mention on the other side of the separator?
      const near = Math.abs(j - mention.start) <= 2 || Math.abs(j - mention.end) <= 2;
      if (near) return cap(word.replace(/[^\p{L}-]+/gu, ""));
    }
  }
  return null;
}

function buildPair(a: LanguageSide, b: LanguageSide, defaultUsed: boolean): PairOutcome {
  const sides = [a, b];
  const onRequest = sides
    .filter((s) => s.entry.status === "on_request")
    .map((s) => s.entry.english_name);
  const status: LanguageStatus = sides.some((s) => s.entry.status === "unsupported")
    ? "unsupported"
    : onRequest.length > 0
      ? "on_request"
      : "supported";
  const value = `${a.entry.english_name} to ${b.entry.english_name}`;
  return {
    kind: "pair",
    first: a,
    second: b,
    value,
    status,
    onRequest,
    confidence: Math.min(a.confidence, b.confidence),
    defaultUsed,
    echo: `Got it: ${a.entry.english_name} and ${b.entry.english_name}.`,
  };
}

/* ---------------- config + status wording (§A.3) ---------------- */

function defaultLanguage(): LanguageEntry | null {
  const raw = assistantConfig.booking.defaultLanguage;
  if (!raw) return null;
  const m = resolveLanguage(raw);
  return m.kind === "hit" ? m.entry : null;
}

function otherSupported(exclude: LanguageEntry): LanguageEntry | null {
  const supported = allLanguages().filter((l) => l.status === "supported");
  return supported.find((l) => l.code !== exclude.code) ?? null;
}

/** English names of the languages we can book today (registry order). */
export function supportedNames(): string[] {
  return allLanguages()
    .filter((l) => l.status === "supported")
    .map((l) => l.english_name);
}

/** "English, Bengali and Arabic" */
export function supportedList(): string {
  const names = supportedNames();
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** §A.3 — the on_request sentence, verbatim from the spec. */
export function onRequestSentence(names: string[]): string {
  const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `I don't have ${list} interpreters confirmed yet. I can send a request and the team will check. Want that?`;
}

/** §A.3 — unsupported: say so and offer a human. */
export function unsupportedSentence(name: string): string {
  return `I can't arrange ${name}. I have ${supportedList()} confirmed — or I can pass you to a person.`;
}

/** The "which two languages" question, registry-driven. */
export function languageQuestion(): string {
  return `Which two languages? For example English and Bengali, or type any other language and I'll check.`;
}

/**
 * R10: exactly one language named. We do not guess the other side of the pair
 * (the flow used to answer "Got it: French and Bengali" for a request that
 * only said French). Name the one we heard and ask for the other, with a
 * confirmed language as the example.
 */
export function partnerQuestion(name: string, exclude?: LanguageEntry | null): string {
  const example = exclude ? otherSupported(exclude) : otherSupported({ code: "" } as LanguageEntry);
  const exampleName = example?.english_name ?? supportedNames()[0] ?? "English";
  return `Which other language should I pair with ${name} (for example ${exampleName})?`;
}

/** Re-ask with the confirmed languages as suggestions (§B, low confidence). */
export function languageReask(reason?: string): string {
  const lead = reason ? `${reason} ` : "";
  return `${lead}Which two languages? I have ${supportedList()} confirmed — or type another language and I'll check.`;
}

export function didYouMean(candidates: Array<string | LanguageEntry>): string {
  const names = candidates
    .slice(0, 2)
    .map((c) => (typeof c === "string" ? c : c.english_name));
  if (names.length === 0) return "Which two languages did you mean?";
  if (names.length === 1) return `Did you mean ${names[0]}?`;
  return `Did you mean ${names[0]} or ${names[1]}?`;
}
