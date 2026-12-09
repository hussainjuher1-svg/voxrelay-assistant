/**
 * Reading the BOOKING SLOT out of a message, instead of the first noun in it.
 *
 * Everything about slot extraction works well once it is known that the message
 * IS an answer. What it could not do is tell the difference between
 *
 *     "french"                                  -> an answer
 *     "English and Bengali"                     -> an answer
 *     "Explain how medical interpreting works"  -> a question of its own
 *
 * Both went through `extractSlots(text, { expectsLanguage: true })`, which reads
 * a bare word in the language position as a language. In the second message the
 * bare word is "Medical", so the booking was answered with
 *
 *     I don't know Medical as an interpreting language.
 *
 * — a made-up language, attributed to the person, in the middle of a booking.
 *
 * These guards are deliberately narrow and PURE: they only veto, they never
 * extract, and every rule fires on a shape that cannot be a valid slot value.
 * The extraction itself (fuzzy matching, misspellings, romanized names, email
 * and phone parsing, dates) is untouched, because it is good and because the
 * deterministic gates depend on it.
 */
import { findLanguageMentions } from "../languagePair";

/** "Explain how medical interpreting works" — a frame that asks for an answer. */
const EXPLAIN_SHAPE =
  /^\s*(?:please\s+)?(?:explain|describe|tell\s+me\s+about|teach\s+me|help\s+me\s+understand|can\s+you\s+(?:explain|describe)|could\s+you\s+(?:explain|describe)|what\s+does\s+.*\s+mean\s+when|what\s+is\s+the\s+difference|difference\s+between)\b/i;

/**
 * Question openers that ask for information rather than name a slot value.
 *
 * `how` is deliberately absent: "how long is the appointment" / "how soon can
 * you come" are real answers to the duration and time questions. The date and
 * contact parsers read their own shapes and are not gated on this.
 */
const INTERROGATIVE_OPEN =
  /^\s*(?:what|whats|what's|why|when|where|which|who|whom|whose|is|are|was|were|do|does|did|can|could|would|should|may|might|tell\s+me|i\s+(?:want|would\s+like)\s+to\s+know|do\s+you\s+know|any\s+idea)\b/i;

/** A yes/no, skip or flow command is always an answer, whatever else it has. */
const YES_NO_OR_COMMAND =
  /^\s*(?:yes|yeah|yep|yup|sure|ok|okay|no|nope|nah|skip|none|nothing|that'?s\s+(?:right|correct|fine|all)|correct|right|sounds\s+good|perfect|great|works|start\s+over|go\s+back|back|change|update|make\s+it|actually|instead|repeat|please\s+do)\b/i;

/** A question mark at the end of a short turn is a question, not a value. */
function endsAsQuestion(text: string): boolean {
  return /\?\s*$/.test(text);
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Strip a leading yes/no so "yes, what is a fistula" is read as the question. */
function afterYesNo(text: string): string {
  return text.replace(YES_NO_OR_COMMAND, "").replace(/^[\s,.!—-]+/, "").trim();
}

/**
 * Is this message a QUESTION about something rather than an answer to the open
 * slot? Used before the language slot is filled.
 */
export function isSlotInterruption(
  text: string,
  opts: { lastQuestion?: string | null } = {},
): boolean {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  const body = YES_NO_OR_COMMAND.test(raw) && wordCount(raw) > 2 ? afterYesNo(raw) : raw;
  if (!body) return false;
  /* A bare language name ("french", "English and Bengali") is an answer, and no
   * question shape can make it one. This is checked first because some language
   * names begin with words that look interrogative. */
  const mentions = findLanguageMentions(body);
  const tokens = body
    .toLowerCase()
    .replace(/[^a-z\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const mentionWords = mentions.reduce((n, m) => n + m.raw.split(/\s+/).length, 0);
  if (mentions.length > 0 && mentionWords === tokens.length) return false;
  if (YES_NO_OR_COMMAND.test(raw) && wordCount(raw) <= 2) return false;

  if (EXPLAIN_SHAPE.test(body)) return true;
  if (endsAsQuestion(body) && wordCount(body) >= 3) return true;
  if (INTERROGATIVE_OPEN.test(body) && wordCount(body) >= 3) return true;
  /* The question on screen is irrelevant to this decision: a question is a
   * question whether it is asked at the service prompt or at the contact one. */
  void opts.lastQuestion;
  return false;
}

/**
 * Is this message an answer to the DATE slot?
 *
 * A date question accepts "tomorrow", "12 Dec", "next Monday", "the 20th", and
 * "2026-12-20". It does not accept a general question, and the past-date path
 * must still see "yesterday at 3pm" so it can explain itself.
 */
export function isDateSlotAnswer(text: string): boolean {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  if (YES_NO_OR_COMMAND.test(raw) && wordCount(raw) <= 2) return true;
  if (/^\s*(?:yesterday|today|tomorrow|tonight)\b/i.test(raw)) return true;
  if (/\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(raw)) return true;
  if (/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/i.test(raw)) return true;
  if (/\b\d{4}-\d{2}-\d{2}\b/.test(raw)) return true;
  if (/\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week|this\s+week)\b/i.test(raw)) return true;
  return !isSlotInterruption(raw);
}

/**
 * Is this message an answer to the TIME slot?
 *
 * "3pm", "15:00", "in the morning", "at noon", "around 4". A question is not,
 * unless it is a short question about the time itself ("is 3pm ok?").
 */
export function isTimeSlotAnswer(text: string): boolean {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  if (YES_NO_OR_COMMAND.test(raw) && wordCount(raw) <= 2) return true;
  if (/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(raw)) return true;
  if (/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/.test(raw)) return true;
  if (/\b(?:noon|midnight|morning|afternoon|evening|tonight|asap|as\s+soon\s+as\s+possible)\b/i.test(raw)) return true;
  if (/\b(?:around|about|at)\s+\d{1,2}\b/i.test(raw)) return true;
  if (/\d{1,2}\s*(?:am|pm)\b/i.test(raw)) return true;
  return !isSlotInterruption(raw);
}

/**
 * Is this message an answer to the CONTACT slot?
 *
 * Any parseable email or phone is an answer. Anything else is judged by shape:
 * a refusal ("I'd rather not"), a channel choice ("use my email"), or a plain
 * short reply stays in the flow; a question goes to the interruption path.
 */
export function isContactSlotAnswer(text: string): boolean {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(raw)) return true;
  if (/^\+?\d[\d\s-()]{6,}$/.test(raw)) return true;
  if (/\b(?:email|e-mail|mail|phone|number|mobile|call|text|either|neither|skip|no|none|nothing)\b/i.test(raw)) return true;
  return !isSlotInterruption(raw);
}
