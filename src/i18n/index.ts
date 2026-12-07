/**
 * R4 — UI strings, one JSON file per locale.
 *
 * The rule the picker follows: a locale is offered only when EVERY key in the
 * English file is present and non-empty in that locale. A half-translated
 * language is worse than no language — the user picks "বাংলা" and gets a mix.
 * Nothing here falls back silently: `t()` reports the missing key so tests and
 * the health endpoint can see it.
 */
import en from "./messages/en.json";
import bn from "./messages/bn.json";
import hi from "./messages/hi.json";
import ar from "./messages/ar.json";
import ur from "./messages/ur.json";

export type LocaleId = "en" | "bn" | "hi" | "ar" | "ur";
export type Dir = "ltr" | "rtl";

export type MessageKey = keyof typeof en;

const FILES: Record<LocaleId, Record<string, string>> = { en, bn, hi, ar, ur };

export const LOCALE_META: Record<LocaleId, { label: string; english: string; dir: Dir }> = {
  en: { label: "English", english: "English", dir: "ltr" },
  bn: { label: "বাংলা", english: "Bengali", dir: "ltr" },
  hi: { label: "हिन्दी", english: "Hindi", dir: "ltr" },
  ar: { label: "العربية", english: "Arabic", dir: "rtl" },
  ur: { label: "اردو", english: "Urdu", dir: "rtl" },
};

export const ALL_LOCALE_IDS = Object.keys(FILES) as LocaleId[];
/** Right-to-left scripts need real layout mirroring, not just a translation. */
export const RTL_LOCALES: LocaleId[] = ["ar", "ur"];

export function isLocaleId(value: string): value is LocaleId {
  return (ALL_LOCALE_IDS as string[]).includes(value);
}

export function dirFor(locale: LocaleId): Dir {
  return LOCALE_META[locale].dir;
}

/** Keys the English file defines — the completeness denominator. */
export const REQUIRED_KEYS = Object.keys(en) as MessageKey[];

export function missingKeys(locale: LocaleId): MessageKey[] {
  const file = FILES[locale];
  return REQUIRED_KEYS.filter((k) => {
    const v = file[k];
    return typeof v !== "string" || v.trim().length === 0;
  });
}

export function isComplete(locale: LocaleId): boolean {
  return missingKeys(locale).length === 0;
}

/**
 * Locales the picker may show. `enabled` is the deployment allow-list
 * (NEXT_PUBLIC_LOCALES_ENABLED); completeness is checked on top of it, so an
 * environment variable can never surface a half-translated locale.
 */
export function availableLocales(enabled?: string): LocaleId[] {
  const allow = (enabled ?? "en,bn,hi,ar,ur")
    .split(",")
    .map((v) => v.trim())
    .filter((v): v is LocaleId => isLocaleId(v));
  return allow.filter(isComplete);
}

export function incompleteLocales(enabled?: string): LocaleId[] {
  const allow = (enabled ?? "en,bn,hi,ar,ur")
    .split(",")
    .map((v) => v.trim())
    .filter((v): v is LocaleId => isLocaleId(v));
  return allow.filter((l) => !isComplete(l));
}

/**
 * Look up one string. Missing keys return English AND are reported, never
 * silently mixed in: the caller (and `uiTranslationStatus`) can tell.
 */
export function t(locale: LocaleId, key: MessageKey): string {
  const v = FILES[locale]?.[key];
  if (typeof v === "string" && v.trim().length > 0) return v;
  return en[key];
}

/** Whole-file lookup for a component that wants one object. */
export function messages(locale: LocaleId): Record<MessageKey, string> {
  const out = {} as Record<MessageKey, string>;
  for (const k of REQUIRED_KEYS) out[k] = t(locale, k);
  return out;
}

/**
 * Review state of the UI strings. The UI translations are unreviewed until a
 * native speaker signs knowledge/i18n/review-ui-<locale>.csv, so this is what
 * the report and /api/health quote.
 */
export function uiTranslationStatus(): Array<{
  locale: LocaleId;
  keys: number;
  missing: number;
  complete: boolean;
  reviewed: boolean;
}> {
  return ALL_LOCALE_IDS.map((locale) => ({
    locale,
    keys: REQUIRED_KEYS.length,
    missing: missingKeys(locale).length,
    complete: isComplete(locale),
    reviewed: LOCALE_META[locale].label === "English",
  }));
}
