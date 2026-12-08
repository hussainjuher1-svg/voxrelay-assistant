/**
 * Phase 3C (fix 4) / Phase 4: gibberish detection — shared by the dialog
 * machine (nudge path) and the NLU combination (never promote gibberish).
 *
 * "Real" = any token appearing in the intent patterns / variants / knowledge
 * terms / complaint lexicon (normalized), or its canonical stem. Single-token
 * inputs need a real token of length >= 2; long fragments (> 6 chars) are
 * always treated as real words so loop-prone probes still count as unknowns.
 */
import { canonicalize } from "../knowledge/tokenize";
import { normalize } from "./normalize";
import { loadComplaintLexicon, loadIntents, loadVocab } from "./load";
import { ROMANIZED_WORDS } from "../understand/language";
import { allLanguages } from "../dialog/languages";

/** Words that address the assistant rather than answer its question. */
const COMMAND_WORDS = [
  "repeat", "again", "help", "help me", "stuck", "lost", "confused",
  "continue", "restart", "start over", "back", "skip", "cancel", "stop",
  "human", "person", "agent", "operator", "wait", "one moment", "hello",
];

export function isGibberish(text: string): boolean {
  const words = normalize(text)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return true;
  if (words.some((w) => w.length > 6)) return false;
  const anchor = new Set<string>();
  const add = (t: string): void => {
    for (const w of normalize(t).split(" ").filter(Boolean)) anchor.add(w);
  };
  for (const w of loadVocab()) add(w);
  const lex = loadComplaintLexicon();
  for (const w of lex.words) add(w);
  for (const p of lex.phrases) add(p);
  for (const def of loadIntents()) {
    for (const v of [
      ...def.patterns,
      ...(def.variants.casual ?? []),
      ...(def.variants.formal ?? []),
      ...(def.variants.escalated ?? []),
      ...(def.variants.bn ?? []),
      ...(def.variants.hi ?? []),
    ]) {
      add(v);
    }
  }
  // romanized Bengali/Hindi words are real, not junk ("kemon acho")
  for (const w of ROMANIZED_WORDS) anchor.add(w);
  /* R6.4: commands about the conversation are words, not noise. Mid-booking
   * "repeat" is six letters, so the nudge fired before the flow could answer
   * it ("I didn't catch that." + the date question), and "help" and "again"
   * went the same way. */
  for (const w of COMMAND_WORDS) anchor.add(w);
  /* R10: a language name is a real word, not noise. Bare "french" (and
   * "francais", "kannada", ...) used to hit the nudge — "I didn't catch that.
   * Try a word or two, like \"book\"." — instead of the language answer. */
  for (const lang of allLanguages()) {
    add(lang.english_name);
    if (lang.endonym) add(lang.endonym);
    for (const a of lang.aliases) add(a);
    for (const m of lang.common_misspellings) add(m);
  }
  const real = (w: string): boolean =>
    anchor.has(w) || anchor.has(canonicalize([w])[0]);
  if (words.length === 1) return !(words[0].length >= 2 && real(words[0]));
  return !words.some(real);
}
