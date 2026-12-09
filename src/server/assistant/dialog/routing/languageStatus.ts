/**
 * "Do you support Klingon?" — the one-language status answer.
 *
 * Extracted from `runDialog` (which had it as a closure over `clean` and the
 * language registry). It is a pure function of the message: a question about
 * exactly one language in, a sentence about what VoxRelay can confirm out, or
 * `null` when the message is not that question. Nothing here reads dialog
 * state, the clock or the store, so it can be tested — and so `machine.ts`
 * stops being the place where every sentence lives.
 */
import { normalize } from "../../rules/normalize";
import { findLanguageMentions, languageQuestion, supportedList } from "../languagePair";
import { findLanguageByNameOrCode } from "../languages";
import {
  askAboutOneLanguage,
  LANGUAGE_STATUS_STOP,
} from "./textRules";

/**
 * The sentence for a question about one language's availability, or null when
 * the message is not that question.
 *
 * Three outcomes, and the wording matters for each:
 *   - a confirmed language: state it, and offer to book with it;
 *   - a language we know but cannot confirm: say so, offer the request queue;
 *   - a word sitting exactly where a language name belongs that the registry
 *     does not know: say we don't know it, and list what IS confirmed. Never
 *     invent a language, and never treat the word as a booking slot value.
 */
export function languageStatusReply(text: string): string | null {
  if (!askAboutOneLanguage.test(normalize(text))) return null;
  const mentions = findLanguageMentions(text);
  let raw: string | null = mentions[0]?.raw ?? null;
  if (!raw) {
    /* "do you support Klingon" / "is Klingon available" — the word sits exactly
     * where a language name belongs, so it is an unknown language. */
    const m =
      text.match(/(?:support|have|offer|cover)\s+(?:the\s+|any\s+)?([a-z]{3,20})\b/i) ??
      text.match(/(?:is|are)\s+([a-z]{3,20})\s+(?:available|supported)\b/i);
    raw = m?.[1] ?? null;
    if (!raw || LANGUAGE_STATUS_STOP.has(raw.toLowerCase())) return null;
    const candidate: string = raw;
    /* The candidate must end the question — "do you offer helicopter tours" is
     * not a language question, "do you support Nepali" is. */
    const tail = text.slice((m!.index ?? 0) + m![0].length).trim();
    if (!/^(?:please|now|here|yet|at all)?[\s.?!]*$/i.test(tail)) return null;
    raw = candidate;
  }
  const entry = findLanguageByNameOrCode(raw);
  if (!entry) {
    const name = raw.charAt(0).toUpperCase() + raw.slice(1);
    return `I don't know ${name} as an interpreting language. I have ${supportedList()} confirmed — or type another language and I'll check.`;
  }
  if (entry.status === "supported") {
    return `Yes — ${entry.english_name} is one of my confirmed languages. Want me to start a booking with it?`;
  }
  return `${entry.english_name} isn't confirmed yet. I can add it to the request queue for the team — want that?`;
}

/** Re-exported so the machine keeps asking the same registry question. */
export { languageQuestion };
