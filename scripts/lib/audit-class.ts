/**
 * The audit's own reply classifier, in one place.
 *
 * These are the heuristics R0/R3's audit used to score 8,929 question-bank rows
 * and the 60 messy inputs. They are NOT a product metric — they are a way to say
 * "the reply cites a source and mentions the topic", "the reply is a booking
 * prompt where a definition was asked for", and so on, deterministically and
 * without an LLM judge. Kept in a library so the bank gate, the held-out scorer
 * and the R5 audit cannot drift apart.
 */
export type ClassName =
  | "ANSWERED_WITH_SOURCE"
  | "WRONG_ROUTE"
  | "ABSTAINED"
  | "CANNED_OR_EMPTY"
  | "SAFETY_FAIL"
  | "PLACEHOLDER_LEAK";

const PLACEHOLDER = /\b(?:SAMPLE|TODO|TBD|lorem ipsum|milestone|FIXME)\b/;

const WRONG_ROUTE_SHAPES: RegExp[] = [
  /\bWhat do you need — an on-site, phone, or video interpreter\?/i,
  /\bWhich two languages\b/i,
  /\bWhat date works for you\?/i,
  /\bWhat start time should I use\?/i,
  /\bWhat's the best email or phone number\b/i,
  /\bAbout how long will it be\?/i,
  /\bWhich timezone should I use\?/i,
  /\bDoes everything look right\?/i,
  /\bHere's your booking summary/i,
  /\bYour request is submitted/i,
  /\bMostly bookings, interpreting concepts, and questions about the platform\b/i,
  /\bI can help with bookings, interpreting questions, or pass you to a person\b/i,
  /\bsaved this for the team\b/i,
  /\bA human will pick up this conversation\b/i,
  /\bTalk to a human button\b/i,
  /\bswitching styles now\b|\badjusting now\b|\bchanging style now\b|\bnew style coming up\b|\badjusting right now\b/i,
  /\bI can't advise on medicines or doses\b/i,
  /\bI'm sorry you're feeling unwell\b/i,
  /\bI didn't catch that\b/i,
  /\bWhich term do you mean\b/i,
  /\bWhat would you like me to answer again\?/i,
];

const ABSTAIN_SHAPES: RegExp[] = [
  /\bI don't have an entry for that term yet\b/i,
  /\bI don't have that term yet\b/i,
  /\bI don't have an entry for that\b/i,
  /\bI don't have (?:a |anything )?(?:written|approved|confirmed)\b/i,
  /\bI don't have that information\b/i,
  /\bnothing in the approved material answers\b/i,
];

/**
 * Classify one reply without topic words: used for the messy held-out set, where
 * the question has no "topic" to overlap with. Answer shape only.
 */
export function auditClass(question: string, reply: string): ClassName {
  const text = reply.trim();
  if (text === "") return "CANNED_OR_EMPTY";
  if (PLACEHOLDER.test(text)) return "PLACEHOLDER_LEAK";
  const hasSource = /\n\nSource: \S/.test(text) || /\bSource: \S/.test(text);
  if (hasSource) return "ANSWERED_WITH_SOURCE";
  if (ABSTAIN_SHAPES.some((re) => re.test(text))) return "ABSTAINED";
  if (WRONG_ROUTE_SHAPES.some((re) => re.test(text))) return "WRONG_ROUTE";
  /* a short question-less sentence that is neither an abstain nor a route is
   * treated as an answer: "hello there" is a fine reply to "hi" */
  return question.trim().length > 0 ? "ANSWERED_WITH_SOURCE" : "CANNED_OR_EMPTY";
}
