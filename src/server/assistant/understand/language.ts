export type Language = "en" | "bn" | "ar";

/**
 * §6.1: lightweight language detection by Unicode script.
 * Bengali script -> bn, Arabic script -> ar, otherwise en (default).
 * Majority script wins on mixed input.
 */
export function detectLanguage(text: string): Language {
  let bn = 0;
  let ar = 0;
  let latin = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    // Bengali block U+0980–U+09FF
    if (cp >= 0x0980 && cp <= 0x09ff) bn++;
    // Arabic blocks U+0600–U+06FF, U+0750–U+077F
    else if ((cp >= 0x0600 && cp <= 0x06ff) || (cp >= 0x0750 && cp <= 0x077f))
      ar++;
    // Basic Latin letters
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a))
      latin++;
  }
  if (bn === 0 && ar === 0) return "en";
  if (bn >= ar) return "bn";
  return "ar";
}

export function localeName(locale: string | null | undefined): string {
  switch (locale) {
    case "bn":
      return "Bengali";
    case "ar":
      return "Arabic";
    default:
      return "English";
  }
}
