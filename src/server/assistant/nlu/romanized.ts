/**
 * R4 — romanized Bengali and Hindi, and script detection.
 *
 * Two jobs, both data-driven (the tables live in nlu/romanized/*.yaml):
 *
 *  1. `romanize(text)` rewrites a Latin-letter Bengali/Hindi message into the
 *     English the rule engine already understands, so "amar ekta dovashi dorkar
 *     agami kal" reaches the booking intent instead of falling through to
 *     unknown. The user's original text is never modified — replies quote it.
 *
 *  2. `detectScript(text)` says which writing system a message is in, which is
 *     what decides whether we answer in Bengali/Arabic/Devanagari or in English
 *     with one short note.
 *
 * Adding a word is a YAML edit. Nothing here contains a Bengali or Hindi word.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

export type ScriptName = "latin" | "bengali" | "arabic" | "devanagari" | "mixed";
export type SupportedLocale = "en" | "bn" | "hi" | "ar" | "ur";

export type RomanizedPack = {
  locale: "bn" | "hi";
  languageName: string;
  script: ScriptName;
  reviewed: boolean;
  reviewer: string;
  reviewedAt: string;
  /** single romanized token -> English words */
  tokens: Map<string, string[]>;
  /** clock words: "sakale" -> am, "baje" -> "" (a filler to drop) */
  meridiem: Map<string, string>;
  /** multi-word romanized phrase -> English phrase (longest wins) */
  phrases: Array<{ pattern: string[]; english: string }>;
  /** Bengali/Devanagari SCRIPT word -> English (script_words: in the data) */
  scriptWords: Map<string, string>;
  /** words that only exist in romanized Bengali/Hindi — see `strong:` */ 
  strong: Set<string>;
  /** intent id -> romanized examples (data, also used by the tests) */
  examples: Record<string, string[]>;
};

const packs = new Map<string, RomanizedPack>();

function packDir(): string {
  return path.join(process.cwd(), "src", "server", "assistant", "nlu", "romanized");
}

function loadPack(file: string): RomanizedPack {
  const doc = parse(readFileSync(path.join(packDir(), file), "utf8")) as {
    locale: "bn" | "hi";
    language_name: string;
    script: string;
    reviewed?: boolean;
    reviewer?: string;
    reviewed_at?: string;
    tokens?: Record<string, string[]>;
    meridiem?: Record<string, string>;
    strong?: string[];
    script_words?: Record<string, string>;
    phrases?: Record<string, string>;
    examples?: Record<string, string[]>;
  };
  const strong = new Set((doc.strong ?? []).map((w) => w.toLowerCase()));
  const scriptWords = new Map<string, string>();
  for (const [k, v] of Object.entries(doc.script_words ?? {})) scriptWords.set(k, String(v));
  const meridiem = new Map<string, string>();
  for (const [k, v] of Object.entries(doc.meridiem ?? {})) {
    meridiem.set(k.toLowerCase(), String(v ?? ""));
  }
  const tokens = new Map<string, string[]>();
  for (const [k, v] of Object.entries(doc.tokens ?? {})) {
    tokens.set(k.toLowerCase(), v);
  }
  const phrases = Object.entries(doc.phrases ?? {})
    .map(([pattern, english]) => ({ pattern: pattern.toLowerCase().split(/\s+/), english }))
    /* longest phrase first, so "koto taka lage" beats "koto taka" */
    .sort((a, b) => b.pattern.length - a.pattern.length || a.english.localeCompare(b.english));
  return {
    locale: doc.locale,
    languageName: doc.language_name,
    script: doc.script.toLowerCase() as ScriptName,
    reviewed: Boolean(doc.reviewed),
    reviewer: doc.reviewer ?? "",
    reviewedAt: doc.reviewed_at ?? "",
    tokens,
    meridiem,
    strong,
    scriptWords,
    phrases,
    examples: doc.examples ?? {},
  };
}

export function romanizedPacks(): RomanizedPack[] {
  if (packs.size === 0) {
    packs.set("bn", loadPack("bengali.yaml"));
    packs.set("hi", loadPack("hindi.yaml"));
  }
  return [...packs.values()];
}

export function romanizedPack(locale: "bn" | "hi"): RomanizedPack {
  romanizedPacks();
  return packs.get(locale)!;
}

/** Test hook: forget the parsed packs. */
export function resetRomanizedCache(): void {
  packs.clear();
}

/* \p{M} matters: Bengali/Devanagari vowel signs are combining marks, not
 * letters, so without it "দোভাষী" splits into three "words". */
const WORD = /[\p{L}\p{M}\p{N}']+/gu;

/** 1..12 — anything else is a date or a count, not a clock hour. */
function clockHour(token: string): number | null {
  if (!/^\d{1,2}$/.test(token)) return null;
  const n = Number(token);
  return n >= 1 && n <= 12 ? n : null;
}

/**
 * Does this message look like romanized Bengali/Hindi at all?
 *
 * R4: this used to count ANY token in the pack, so "how do I book an
 * interpreter?" scored as Hindi ("do", "an", "interpreter" all appear as
 * translation values) and an English question got a Hindi reply. Evidence must
 * now be STRONG: a word that only exists in romanized Bengali/Hindi
 * (`strong:` in the data files), or two multi-word phrases.
 */
export function looksRomanized(text: string): boolean {
  const words = (text.toLowerCase().match(WORD) ?? []).filter(Boolean);
  if (words.length === 0) return false;
  for (const pack of romanizedPacks()) {
    if (words.some((w) => pack.strong.has(w))) return true;
    const phraseHits = pack.phrases.filter(
      (p) => p.pattern.length > 1 && matchesPhrase(p.pattern, words),
    ).length;
    if (phraseHits >= 2) return true;
  }
  return false;
}

/* Script digits are a character mapping, not a translation: ০-৯ and ०-९ are
 * the same numbers as 0-9, which is what the slot parsers read. */
const DIGITS: Record<string, string> = {
  "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
  "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9",
  "०": "0", "१": "1", "२": "2", "३": "3", "४": "4",
  "५": "5", "६": "6", "७": "7", "८": "8", "९": "9",
};

function asciiDigits(text: string): string {
  return text.replace(/[০-৯०-९]/g, (d) => DIGITS[d] ?? d);
}

/** The pack that owns a non-Latin script, if any. */
function scriptLocalePack(script: ScriptName): RomanizedPack | null {
  const locale = script === "bengali" ? "bn" : script === "devanagari" ? "hi" : null;
  if (!locale) return null;
  return romanizedPack(locale);
}

function matchesPhrase(pattern: string[], words: string[]): boolean {
  for (let i = 0; i + pattern.length <= words.length; i += 1) {
    if (pattern.every((w, k) => words[i + k] === w)) return true;
  }
  return false;
}

export type RomanizeResult = {
  /** the English the rule engine should read */
  text: string;
  /** true when at least one token or phrase was rewritten */
  rewrote: boolean;
  /** which pack matched more, null when neither matched */
  locale: "bn" | "hi" | null;
  hits: number;
};

/**
 * Rewrite a romanized message into English words the classifier knows.
 *
 * Word order is preserved, unknown Latin words are left alone (so an English
 * sentence with one Bengali word still reads as English), and a phrase match
 * consumes its tokens so "koto taka lage" does not also emit "price price".
 */
export function romanize(text: string): RomanizeResult {
  const lowered = text.toLowerCase();
  const words = lowered.match(WORD) ?? [];
  if (words.length === 0) return { text, rewrote: false, locale: null, hits: 0 };
  /* No strong evidence -> leave the message exactly as typed. Rewriting on weak
   * evidence produced "Hello" -> "hi" for ordinary English, which is how an
   * English question ended up in the Hindi reply path. */
  /* Messages typed in Bengali or Devanagari letters: translate word by word
   * from script_words: (also data, also reviewed: false). */
  const script = detectScript(text);
  const fromScript = scriptLocalePack(script);
  if (fromScript) {
    const out: string[] = [];
    let hits = 0;
    for (const raw of text.match(WORD) ?? []) {
      const w = raw.normalize("NFC");
      /* "৯টায়" = the number plus a clock suffix; map the digits and the suffix
       * separately so "সকাল ৯টায়" reads as "morning 9 o clock". */
      const digitsOnly = asciiDigits(w);
      const suffix = fromScript.scriptWords.get(w.replace(/^[0-9\u09E6-\u09EF\u0966-\u096F]+/, ""));
      const mapped = fromScript.scriptWords.get(w) ?? suffix;
      if (mapped && digitsOnly !== w) {
        out.push(digitsOnly.replace(/[\u0980-\u09FF\u0900-\u097F]+$/u, ""), mapped);
        hits += 1;
      } else if (mapped) {
        out.push(mapped);
        hits += 1;
      } else out.push(digitsOnly);
    }
    if (hits === 0) return { text, rewrote: false, locale: null, hits: 0 };
    return { text: out.join(" "), rewrote: true, locale: fromScript.locale, hits };
  }
  if (!looksRomanized(lowered)) return { text, rewrote: false, locale: null, hits: 0 };

  let best: { pack: RomanizedPack; out: string[]; hits: number; strongHits: number } | null = null;
  for (const pack of romanizedPacks()) {
    const out: string[] = [];
    let hits = 0;
    /* A word in both packs ("rad", "hata") must not decide the language: the
     * pack with more STRONG (unambiguous) words wins the tie. */
    const strongHits = words.filter((w) => pack.strong.has(w)).length;
    let i = 0;
    let lastWasMapped = false;
    while (i < words.length) {
      const phrase = pack.phrases.find(
        (p) => p.pattern.length > 1 && p.pattern.every((w, k) => words[i + k] === w),
      );
      if (phrase) {
        out.push(phrase.english);
        hits += phrase.pattern.length;
        lastWasMapped = true;
        i += phrase.pattern.length;
        continue;
      }
      const w = words[i]!;

      /* Clock words: "sakale 9" / "9 tar" become a real time ("9am"), which is
       * the only shape the slot parser reads. The word -> am/pm table is data;
       * a word mapped to "" is filler and is dropped. */
      const mer = pack.meridiem.get(w);
      if (mer !== undefined) {
        hits += 1;
        const next = words[i + 1];
        const prev = out[out.length - 1];
        if (mer !== "" && next && /^\d{1,2}$/.test(next) && clockHour(next) !== null) {
          out.push(`${next}${mer}`);
          i += 2;
        } else if (mer !== "" && prev && /^\d{1,2}$/.test(prev) && clockHour(prev) !== null) {
          out[out.length - 1] = `${prev}${mer}`;
          i += 1;
        } else {
          i += 1;
        }
        lastWasMapped = true;
        continue;
      }

      const mapped = pack.tokens.get(w);
      if (mapped) {
        /* "agami kal" -> "next tomorrow tomorrow" was a real defect: a phrase
         * and a token both carried the same meaning. Skip a mapped word when
         * it repeats the word the previous mapping just produced. */
        const repeat =
          lastWasMapped &&
          mapped.length === 1 &&
          out.length > 0 &&
          out[out.length - 1] === mapped[0];
        if (!repeat) out.push(...mapped);
        hits += 1;
        lastWasMapped = true;
      } else {
        out.push(w);
        lastWasMapped = false;
      }
      i += 1;
    }
    const better =
      !best ||
      strongHits > best.strongHits ||
      (strongHits === best.strongHits && hits > best.hits);
    if (better) best = { pack, out, hits, strongHits };
  }

  if (!best || best.hits === 0) return { text, rewrote: false, locale: null, hits: 0 };
  return { text: best.out.join(" "), rewrote: true, locale: best.pack.locale, hits: best.hits };
}

/* ------------------------------------------------------------------ */
/* script detection                                                    */
/* ------------------------------------------------------------------ */

const BENGALI = /[\u0980-\u09FF]/;
const DEVANAGARI = /[\u0900-\u097F]/;
const ARABIC = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LATIN = /[A-Za-z]/;

/** Which script(s) a message is written in. */
export function detectScript(text: string): ScriptName {
  const counts = { bengali: 0, devanagari: 0, arabic: 0, latin: 0 };
  for (const ch of text) {
    if (BENGALI.test(ch)) counts.bengali += 1;
    else if (DEVANAGARI.test(ch)) counts.devanagari += 1;
    else if (ARABIC.test(ch)) counts.arabic += 1;
    else if (LATIN.test(ch)) counts.latin += 1;
  }
  const nonLatin = counts.bengali + counts.devanagari + counts.arabic;
  if (nonLatin === 0) return "latin";
  /* a message is "in" a script when that script is actually used, even if a
   * few Latin words are mixed in — that is how people type. */
  const winner = (["bengali", "devanagari", "arabic"] as const)
    .map((k) => ({ k, n: counts[k] }))
    .sort((a, b) => b.n - a.n)[0]!;
  if (winner.n === 0) return "latin";
  if (counts.latin > winner.n * 3) return "mixed";
  return winner.k;
}

/** Script -> the locale that script implies. */
export function localeForScript(script: ScriptName): SupportedLocale | null {
  switch (script) {
    case "bengali":
      return "bn";
    case "devanagari":
      return "hi";
    case "arabic":
      return "ar";
    default:
      return null;
  }
}

/**
 * The locale we should answer in for a message: script first, then romanized
 * Bengali/Hindi, then the picker's choice, then English.
 */
export function answerLocale(text: string, picked?: string | null): SupportedLocale {
  const script = detectScript(text);
  const byScript = localeForScript(script);
  if (byScript) return byScript;
  const roman = romanize(text);
  if (roman.locale) return roman.locale;
  if (picked === "bn" || picked === "hi" || picked === "ar" || picked === "ur" || picked === "en") {
    return picked;
  }
  return "en";
}
