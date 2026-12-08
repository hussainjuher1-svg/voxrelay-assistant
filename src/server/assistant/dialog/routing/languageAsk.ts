/**
 * Routing helpers for language and setting answers.
 *
 * Extracted from `dialog/machine.ts` (R11, §16.9). The machine had grown two
 * duplications of the same question — "is this message really about a
 * language?" and "is this message really just a setting?" — in different
 * places, and the booking flow could not answer either without a flow state.
 * Everything here is pure: text in, decision out, no state, no I/O beyond the
 * registries the rest of the dialog already reads.
 */
import { extractSlots, type ServiceType } from "../slots";
import { findLanguageMentions } from "../languagePair";

/**
 * Words that can surround a language name without making the message about
 * something else. "french", "french please", "the french language",
 * "french interpreter" and "what about french" are all still language
 * questions.
 */
const LANGUAGE_FILLER = new Set([
  /* pure padding around a name */
  "please", "thanks", "thank", "you", "the", "a", "an", "ok", "okay", "yes",
  "hey", "hi", "hello", "also", "too", "just", "only", "and", "one", "someone",
  "any", "some",
  /* the language frame itself */
  "language", "languages", "interpreter", "interpreters", "speaker", "speakers",
  "translator", "translators",
  /* hinges: "what about french", "how about french" */
  "what", "about", "how", "of", "in", "for", "with", "to", "me", "us",
]);
/* Deliberately NOT filler: "do", "you", "have", "need", "want", "support",
 * "offer", "cover", "book", "booking", "arrange", "provide", "get", "give".
 * They turn a sentence into a request: "do you have interpreters for bengali"
 * is a booking request, and treating its words as padding made it a cold-start
 * language question that never started the booking. */

/* Deliberately NOT filler: "book", "booking", "arrange", "provide". "book a
 * spanish interpreter" is a booking request that fills the language slot, and
 * treating "book" as padding made it a cold-start language question instead. */

/**
 * A hinge already tells us the person is naming a language ("i mean …",
 * "what about …"), so the words a REQUEST is made of do not turn the fragment
 * into a different kind of message: "i mean i need french" is still a language,
 * and reading the hinge without this vocabulary dropped the language and filed
 * a missing-term ticket for the words "i need french".
 */
const LANGUAGE_REQUEST_WORDS = new Set([
  "i", "need", "want", "would", "like", "prefer", "get", "have", "do", "does",
  "can", "could", "may", "please", "thanks", "thank", "you", "we", "my", "me",
  "us", "a", "an", "the", "it", "that", "this", "there", "is", "are", "be",
  "for", "with", "in", "on", "at", "to", "of", "and", "or", "also", "just",
  "now", "instead", "actually", "sorry", "no", "yes", "ok", "okay", "sure",
]);

/** `isBareLanguageOnly`, but tolerant of the request frame around a hinge. */
export function isHingedLanguageOnly(text: string, raws: string[]): boolean {
  if (isBareLanguageOnly(text, raws)) return true;
  const nameTokens = new Set(raws.join(" ").toLowerCase().split(WORD_SPLIT).filter(Boolean));
  const tokens = String(text ?? "").toLowerCase().split(WORD_SPLIT).filter(Boolean);
  if (tokens.length === 0 || nameTokens.size === 0) return false;
  return (
    tokens.some((t) => nameTokens.has(t)) &&
    tokens.every(
      (t) => nameTokens.has(t) || LANGUAGE_FILLER.has(t) || LANGUAGE_REQUEST_WORDS.has(t),
    )
  );
}

const WORD_SPLIT =
  /[^a-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u06ff\u0900-\u0dff]+/;

/**
 * True when the only content words in `text` are the language names it names
 * ("french", "francais please", "what about french"). This is what lets a bare
 * language name reach the registry answer instead of the nudge.
 */
export function isBareLanguageOnly(text: string, raws: string[]): boolean {
  const nameTokens = new Set(raws.join(" ").toLowerCase().split(WORD_SPLIT).filter(Boolean));
  const lower = String(text ?? "").toLowerCase();
  /* A question mark or "?" is not a content word. */
  const tokens = lower.split(WORD_SPLIT).filter(Boolean);
  if (tokens.length === 0 || nameTokens.size === 0) return false;
  return (
    tokens.some((t) => nameTokens.has(t)) &&
    tokens.every((t) => nameTokens.has(t) || LANGUAGE_FILLER.has(t))
  );
}

/**
 * "what about spanish", "and japanese?", "i mean french", "actually kannada".
 *
 * The leading phrase is a conversational hinge, not part of the subject. Two
 * kinds are distinguished because they mean opposite things:
 *
 *   - `what about` / `how about` / `and` add a topic ("what about spanish"
 *     after "i need french" asks about Spanish too);
 *   - `i mean` / `i meant` / `actually` / `sorry` retract the previous answer
 *     ("i mean japanese" replaces French, it does not pair with it).
 */
const SWITCH_LEAD = /^\s*(?:and\s+)?(?:what|how)\s+about\s+(.{2,60})$/i;
const CORRECTION_LEAD =
  /^\s*(?:no[,\s]+|sorry[,\s]+|actually[,\s]+)?(?:i\s+(?:mean|meant|said)|make\s+it|change\s+it\s+to)\s+(.{2,60})$/i;

export type LanguageLead = { text: string; kind: "plain" | "switch" | "correction" };

export function stripLanguageLead(text: string): LanguageLead {
  const t = String(text ?? "").trim();
  const corr = t.match(CORRECTION_LEAD);
  if (corr?.[1]) return { text: corr[1].replace(/[.?!]+\s*$/, "").trim(), kind: "correction" };
  const sw = t.match(SWITCH_LEAD);
  if (sw?.[1]) return { text: sw[1].replace(/[.?!]+\s*$/, "").trim(), kind: "switch" };
  return { text: t, kind: "plain" };
}

/**
 * A message that is nothing but a setting ("Video", "clinic", "by phone").
 *
 * Returns the service the booking flow would store, so a flow that lost its
 * state can be resumed from the question that is on screen instead of sending
 * "Video" to the knowledge base — which answered it with the How-to-Book
 * article. The `clinic`/`hospital` words carry their own setting, exactly as
 * they do inside the flow.
 */
export function bareServiceWord(
  text: string,
  now: Date,
): { service: ServiceType; setting?: string } | null {
  const t = String(text ?? "").trim();
  if (!t || t.split(/\s+/).length > 3) return null;
  const { slots } = extractSlots(t, now, {});
  const service = slots.service;
  if (!service) return null;
  /* Anything else substantive in the message means this is not just a setting
     answer ("video interpreter for french tomorrow" is a full request want,
     not a reply to the setting question). */
  const allowed = new Set(["service", "setting"]);
  for (const key of Object.keys(slots)) {
    if (!allowed.has(key)) return null;
  }
  return { service, setting: slots.setting };
}

/** The questions this module can recover a flow from, as the machine prints them. */
export const SERVICE_QUESTION = /on-site, phone, or video/i;
/**
 * Only the booking flow's own language question. The cold-start partner
 * question ("Which other language should I pair with French…") is deliberately
 * NOT here: it is asked with the language already known and remembered, and
 * treating it as a lost-flow question reset that memory.
 */
export const LANGUAGE_QUESTION = /which two languages/i;

/** The language names in `text`, in order, de-duplicated. */
export function languageLabels(text: string): string[] {
  return [...new Set(findLanguageMentions(text).map((m) => m.label))];
}
