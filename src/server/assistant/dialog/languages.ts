/**
 * Phase 3E (A/B/C): the interpreting-language registry and its matcher.
 *
 * data/languages.yaml is the single source of truth. This module is the only
 * place that knows how a language name is spelled, what it is called in its
 * own script, whether it is RTL, and whether we can provide it.
 *
 * Matching order (first hit wins, per Phase 3E §B):
 *   1. exact   — english_name / endonym / alias after normalization
 *   2. prefix  — a unique 3+ letter prefix ("eng" -> English)
 *   3. sound   — soundex + romanization variants, edit distance <= 2
 *   4. jaro    — Jaro-Winkler >= 0.92 against aliases
 * Every hit carries a confidence 0..1. Nothing below CONFIDENCE_ASK is ever
 * accepted silently.
 *
 * No packages: soundex, the romanization folding and Jaro-Winkler are all
 * implemented here.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { editDistance } from "../rules/fuzzy";

export type LanguageStatus = "supported" | "on_request" | "unsupported";

export type LanguageEntry = {
  code: string;
  english_name: string;
  endonym: string;
  aliases: string[];
  common_misspellings: string[];
  script: string;
  rtl: boolean;
  status: LanguageStatus;
  /** Phase 3E: seeded from general knowledge — owner must verify. */
  reviewed: boolean;
  notes?: string;
};

type RegistryDoc = {
  version: number;
  reviewed: boolean;
  languages: LanguageEntry[];
};

/* ------------------------------------------------------------------ */
/* loading                                                             */
/* ------------------------------------------------------------------ */

let cache: { signature: string; entries: LanguageEntry[] } | null = null;

function registryPath(): string {
  return path.join(process.cwd(), "data", "languages.yaml");
}

function readRegistry(): LanguageEntry[] {
  const file = registryPath();
  let signature = "missing";
  try {
    const st = statSync(file);
    signature = `${st.mtimeMs}:${st.size}`;
  } catch {
    return [];
  }
  if (cache && cache.signature === signature) return cache.entries;
  const doc = parse(readFileSync(file, "utf8")) as RegistryDoc;
  const entries = (doc?.languages ?? [])
    .filter(
      (l) => l && typeof l.code === "string" && typeof l.english_name === "string",
    )
    .map((l) => ({
      ...l,
      aliases: Array.isArray(l.aliases) ? l.aliases : [],
      common_misspellings: Array.isArray(l.common_misspellings)
        ? l.common_misspellings
        : [],
      endonym: typeof l.endonym === "string" ? l.endonym : l.english_name,
      rtl: Boolean(l.rtl),
      reviewed: l.reviewed === true,
      status: (l.status ?? "on_request") as LanguageStatus,
    }));
  cache = { signature, entries };
  return entries;
}

/** Test hook. */
export function resetLanguageCache(): void {
  cache = null;
}

export function allLanguages(): LanguageEntry[] {
  return readRegistry().slice();
}

export function byStatus(status: LanguageStatus): LanguageEntry[] {
  return readRegistry().filter((l) => l.status === status);
}

/** English names we can actually book today, in registry order. */
export function supportedLanguageNames(): string[] {
  return byStatus("supported").map((l) => l.english_name);
}

export function onRequestCount(): number {
  return byStatus("on_request").length;
}

/** The display label used in a booking ("Bengali (Bangla)"). */
export function displayName(entry: LanguageEntry): string {
  const endonym = entry.endonym.trim();
  if (!endonym) return entry.english_name;
  // Only append the endonym when it adds information and is not a script we
  // cannot render next to Latin text — endonyms are always plain text.
  if (endonym.toLowerCase() === entry.english_name.toLowerCase()) {
    return entry.english_name;
  }
  return `${entry.english_name} (${endonym})`;
}

/** Short label used in replies: "Bengali", "French". */
export function shortName(entry: LanguageEntry): string {
  return entry.english_name;
}

export function findLanguageByNameOrCode(key: string): LanguageEntry | null {
  const k = key.trim().toLowerCase();
  return (
    readRegistry().find(
      (l) =>
        l.code.toLowerCase() === k ||
        l.english_name.toLowerCase() === k ||
        l.aliases.some((a) => a.toLowerCase() === k),
    ) ?? null
  );
}

/* ------------------------------------------------------------------ */
/* normalization                                                       */
/* ------------------------------------------------------------------ */

/** Fold Latin diacritics so "Français" and "francais" are the same key. */
function foldLatin(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[Øø]/g, "o")
    .replace(/[Đđ]/g, "d")
    .replace(/[Łł]/g, "l")
    .replace(/[Ææ]/g, "ae")
    .replace(/[Œœ]/g, "oe")
    .replace(/ß/g, "ss");
}

/**
 * Lowercase, trim, drop "language"/"speaking", strip punctuation that is not
 * part of a name, collapse spaces. Native scripts pass through unchanged
 * (they are matched literally).
 */
export function normalizeLanguageText(input: string): string {
  let s = foldLatin(String(input ?? "").toLowerCase().trim());
  s = s.replace(/[.,;:!?"“”„«»()[\]{}*_/\\|]+/g, " ");
  s = s
    .replace(/^the\s+/, "")
    .replace(/\b(?:the\s+)?(?:languages?|speaking|speakers?)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

/**
 * Soundex (classic, adapted so non-ASCII letters are simply skipped). Failed
 * names come back as "" and are excluded from the phonetic pass.
 */
export function soundex(word: string): string {
  const letters = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!letters) return "";
  const codes: Record<string, string> = {
    b: "1", f: "1", p: "1", v: "1",
    c: "2", g: "2", j: "2", k: "2", q: "2", s: "2", x: "2", z: "2",
    d: "3", t: "3",
    l: "4",
    m: "5", n: "5",
    r: "6",
  };
  const first = letters[0]!;
  let out = first.toUpperCase();
  let last = codes[first] ?? "";
  for (const ch of letters.slice(1)) {
    const code = codes[ch] ?? "";
    if (code && code !== last) out += code;
    if (ch !== "h" && ch !== "w") last = code; // h/w never reset the run
    if (out.length === 4) break;
  }
  return (out + "000").slice(0, 4);
}

/**
 * Romanization folding for South-Asian / Arabic / Persian spellings that
 * soundex alone misses: aspirates, retroflexes, q/k, ph/f, w/v, doubled
 * vowels. Deterministic and ordered.
 */
export function romanizeFold(word: string): string {
  let s = foldLatin(word.toLowerCase()).replace(/[^a-z]/g, "");
  const rules: Array<[RegExp, string]> = [
    [/ph/g, "f"],
    [/gh/g, "g"],
    [/kh/g, "k"],
    [/ch/g, "c"],
    [/th/g, "t"],
    [/sh/g, "s"],
    [/bh/g, "b"],
    [/dh/g, "d"],
    [/jh/g, "j"],
    [/rh/g, "r"],
    [/ck/g, "k"],
    [/qu/g, "k"],
    [/q/g, "k"],
    [/x/g, "ks"],
    [/z/g, "j"],
    [/w/g, "v"],
    [/ee/g, "i"],
    [/ea/g, "i"],
    [/oo/g, "u"],
    [/ou/g, "u"],
    [/y$/g, "i"],
  ];
  for (const [re, to] of rules) s = s.replace(re, to);
  // collapse doubled letters
  s = s.replace(/([a-z])\1+/g, "$1");
  return s;
}

/** Jaro-Winkler similarity (0..1), prefix scale 0.1 capped at 4 chars. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const aLen = a.length;
  const bLen = b.length;
  const window = Math.max(0, Math.floor(Math.max(aLen, bLen) / 2) - 1);
  const aFlags = new Array<boolean>(aLen).fill(false);
  const bFlags = new Array<boolean>(bLen).fill(false);
  let matches = 0;
  for (let i = 0; i < aLen; i++) {
    const lo = Math.max(0, i - window);
    const hi = Math.min(bLen - 1, i + window);
    for (let j = lo; j <= hi; j++) {
      if (bFlags[j] || a[i] !== b[j]) continue;
      aFlags[i] = true;
      bFlags[j] = true;
      matches += 1;
      break;
    }
  }
  if (matches === 0) return 0;
  let t = 0;
  let k = 0;
  for (let i = 0; i < aLen; i++) {
    if (!aFlags[i]) continue;
    while (!bFlags[k]) k += 1;
    if (a[i] !== b[k]) t += 1;
    k += 1;
  }
  const transpositions = t / 2;
  const jaro =
    (matches / aLen + matches / bLen + (matches - transpositions) / matches) / 3;
  let prefix = 0;
  while (prefix < Math.min(4, aLen, bLen) && a[prefix] === b[prefix]) prefix += 1;
  return jaro + prefix * 0.1 * (1 - jaro);
}

/* ------------------------------------------------------------------ */
/* index                                                               */
/* ------------------------------------------------------------------ */

/** Confidence at or above which a single candidate is accepted silently. */
export const CONFIDENCE_ACCEPT = 0.92;
/** Confidence at or above which we ask "did you mean X or Y?". */
export const CONFIDENCE_ASK = 0.8;

type KeyEntry = { key: string; entry: LanguageEntry };

/** Prefixes/words that are ordinary English — never treated as a language. */
const PREFIX_BLOCK = new Set([
  "man", "men", "and", "the", "you", "not", "can", "for", "are", "was", "one",
  "two", "get", "got", "our", "out", "his", "her", "its", "all", "any", "use",
  "may", "kin", "tab", "arm", "sin", "tea", "sea", "bad", "big", "mad", "red",
]);

/**
 * Ordinary English words that must never be read as a language name, even if
 * they are a typo away from one ("man" is two edits from "Lao").
 */
const NOT_A_LANGUAGE_WORD = new Set([
  "man", "men", "the", "and", "you", "not", "can", "for", "are", "was", "one",
  "two", "get", "got", "our", "out", "his", "her", "its", "all", "any", "use",
  "may", "kin", "tab", "arm", "sin", "tea", "sea", "bad", "big", "mad", "red",
  "yes", "no", "ok", "okay", "hi", "hello", "hey", "help", "book", "sick",
  "ill", "fever", "pain", "dose", "mail", "email", "phone", "video", "clinic",
  "today", "tomorrow", "time", "date", "hour", "skip", "please", "thanks",
  "speak", "speaking", "translate", "interpreter", "patient", "hospital",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december", "week", "month", "year",
]);

type Index = {
  keys: KeyEntry[];
  byKey: Map<string, LanguageEntry[]>;
};

let indexCache: { signature: string; index: Index } | null = null;

function buildIndex(): Index {
  const entries = readRegistry();
  const signature = entries.map((e) => e.code).join(",");
  if (indexCache && indexCache.signature === signature) return indexCache.index;

  const keys: KeyEntry[] = [];
  const byKey = new Map<string, LanguageEntry[]>();
  const add = (raw: string, entry: LanguageEntry, weight: number) => {
    const key = normalizeLanguageText(raw);
    if (!key || key.length < 2) return;
    keys.push({ key, entry });
    const list = byKey.get(key) ?? [];
    if (!list.includes(entry)) list.push(entry);
    byKey.set(key, list);
    // remember the strongest per-key weight in the key list order
    (entry as LanguageEntry & { _w?: number })._w = weight;
  };
  for (const entry of entries) {
    add(entry.english_name, entry, 1);
    add(entry.endonym, entry, 1);
    for (const alias of entry.aliases ?? []) add(alias, entry, 0.98);
    for (const typo of entry.common_misspellings ?? []) add(typo, entry, 0.96);
  }
  const index = { keys, byKey };
  indexCache = { signature, index };
  return index;
}

/* ------------------------------------------------------------------ */
/* matching                                                            */
/* ------------------------------------------------------------------ */

export type LanguageMatch =
  | {
      kind: "hit";
      entry: LanguageEntry;
      confidence: number;
      via: "exact" | "prefix" | "phonetic" | "jaro";
      /** the text the user actually typed */
      matched: string;
    }
  | { kind: "ambiguous"; candidates: LanguageEntry[]; confidence: number }
  | { kind: "miss" };

export type MatchOptions = {
  /** allow the 3-letter prefix pass (off inside free text) */
  prefix?: boolean;
  allowSound?: boolean;
};

/**
 * Resolve ONE word or phrase to a registry entry.
 * Phase 3E §B order: exact -> unique prefix -> sound-alike -> Jaro-Winkler.
 */
export function resolveLanguage(
  input: string,
  opts: MatchOptions = {},
): LanguageMatch {
  const raw = String(input ?? "").trim();
  if (!raw) return { kind: "miss" };
  const key = normalizeLanguageText(raw);
  if (!key) return { kind: "miss" };
  const index = buildIndex();

  /* 1. exact on name / endonym / alias / known misspelling */
  const exact = index.byKey.get(key);
  if (exact && exact.length > 0) {
    const entry = exact[0]!;
    // an exact hit on our own misspelling list is still an exact hit
    return { kind: "hit", entry, confidence: 1, via: "exact", matched: raw };
  }

  if (NOT_A_LANGUAGE_WORD.has(key)) return { kind: "miss" };

  /* 2. unique prefix of 3+ letters */
  if (opts.prefix !== false && key.length >= 3 && /^[a-z]+$/.test(key) && !PREFIX_BLOCK.has(key)) {
    const hits = index.keys.filter((k) => k.key.startsWith(key));
    const unique = dedupe(hits.map((h) => h.entry));
    if (unique.length === 1) {
      // a 3-letter prefix of a 4-letter name is weak: ask instead of guessing
      const name = normalizeLanguageText(unique[0]!.english_name);
      const confidence = key.length >= 4 || name.length <= 6 ? 0.95 : 0.9;
      return { kind: "hit", entry: unique[0]!, confidence, via: "prefix", matched: raw };
    }
    if (unique.length > 1) {
      // e.g. "ma" is not allowed (2 letters), "kan" -> Kannada only
      return { kind: "ambiguous", candidates: unique.slice(0, 4), confidence: 0.7 };
    }
  }

  /* 3. sound-alike: soundex or romanization match + edit distance <= 2 */
  if (opts.allowSound !== false && /^[a-z]+$/.test(key) && key.length >= 3) {
    const folded = romanizeFold(key);
    const sx = soundex(key);
    const candidates: Array<{ entry: LanguageEntry; confidence: number; via: "phonetic" | "jaro" }> = [];
    for (const entry of readRegistry()) {
      const labels = [entry.english_name, ...(entry.aliases ?? [])];
      let best = 0;
      for (const label of labels) {
        const lk = normalizeLanguageText(label);
        if (!lk || !/^[a-z]+$/.test(lk)) continue;
        // typos keep their first letter — this blocks "sindhi" -> "hindi"
        if (key[0] !== lk[0]) continue;
        const dist = editDistance(key, lk);
        const foldedDist = editDistance(folded, romanizeFold(lk));
        const sameSound = sx !== "" && sx === soundex(lk);
        // One edit on a name of reasonable length is a typo we can accept.
        // Everything weaker has to sound the same AND stay close in ratio —
        // otherwise "your" becomes Cantonese and "policy" becomes Polish.
        const ratio = dist / Math.max(1, Math.min(key.length, lk.length));
        let c = 0;
        if (dist <= 1 && ratio <= 0.34) c = 0.94;
        else if (dist === 2 && sameSound && ratio <= 0.3) c = 0.88;
        else if (sameSound && foldedDist <= 1 && ratio <= 0.34) c = 0.9;
        else if (sameSound && dist <= 3 && ratio <= 0.25) c = 0.85;
        if (c > best) best = c;
      }
      if (best > 0) candidates.push({ entry, confidence: best, via: "phonetic" });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.confidence - a.confidence);
      const top = candidates[0]!;
      const second = candidates[1];
      if (second && top.confidence - second.confidence < 0.03) {
        return { kind: "ambiguous", candidates: [top.entry, second.entry], confidence: top.confidence };
      }
      return {
        kind: "hit",
        entry: top.entry,
        confidence: top.confidence,
        via: "phonetic",
        matched: raw,
      };
    }
  }

  /* 4. Jaro-Winkler >= 0.92 on any label */
  if (opts.allowSound !== false && key.length >= 4) {
    let best: { entry: LanguageEntry; score: number } | null = null;
    for (const entry of readRegistry()) {
      for (const label of [entry.english_name, ...(entry.aliases ?? [])]) {
        const lk = normalizeLanguageText(label);
        if (!lk) continue;
        const score = jaroWinkler(key, lk);
        if (score >= 0.92 && (!best || score > best.score)) best = { entry, score };
      }
    }
    if (best) {
      return {
        kind: "hit",
        entry: best.entry,
        confidence: best.score,
        via: "jaro",
        matched: raw,
      };
    }
  }

  return { kind: "miss" };
}

function dedupe(entries: LanguageEntry[]): LanguageEntry[] {
  const out: LanguageEntry[] = [];
  for (const e of entries) if (!out.includes(e)) out.push(e);
  return out;
}

/** Convenience for slot code: entry or null (no ambiguity handling). */
export function languageByName(input: string): LanguageEntry | null {
  const m = resolveLanguage(input);
  return m.kind === "hit" && m.confidence >= CONFIDENCE_ACCEPT ? m.entry : null;
}
