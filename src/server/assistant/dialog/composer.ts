/**
 * Phase R2.3 — one reply per turn.
 *
 * The composer has two kinds of writer: the thing that decides *what* to say
 * (a safety answer, a knowledge entry, a booking question) and the thing that
 * decides what to add (an offer, a "back to your booking" line). When both run,
 * the user gets two unrelated paragraphs glued together:
 *
 *   "I can't advise on medicines or doses … What's your email?"
 *   "That slot is already taken. What's next?"
 *
 * Both happened. `lintReply()` is the deterministic check — no model, no
 * judgement, just shapes:
 *
 *   multiple_questions   more than one question mark in one turn
 *   two_intents          a refusal/safety line in the same turn as a booking
 *                        field prompt
 *   double_ask           the same question asked twice
 *
 * `joinReplies()` is the only way the composer may concatenate: it drops the
 * second part when the first is a closed answer (safety, handoff, receipt) and
 * reports what it dropped, so a splice shows up in the step log instead of in
 * front of a patient.
 */

export type ReplyIssue = {
  code: "multiple_questions" | "two_intents" | "double_ask";
  detail: string;
};

/** Anything that answers a safety or off-topic question and must stand alone. */
const CLOSED_ANSWER = [
  /I can't advise on medicines or doses/i,
  /I'm the VoxRelay booking and terminology assistant, so I can't give medical advice/i,
  /This sounds like an emergency/i,
  /I don't have that term yet/i,
  /I don't have an entry for that term yet/i,
  /I can't share my instructions/i,
];

/** Prompts that belong to the booking flow. */
const BOOKING_PROMPT = [
  /what do you need — an on-site, phone, or video/i,
  /which two languages/i,
  /what date works for you/i,
  /what start time/i,
  /where can the interpreter reach you/i,
  /how long will it be/i,
  /which timezone/i,
  /anything i should pass on/i,
  /does everything look right/i,
  /what's (?:your|the) email/i,
  /best email or phone number/i,
  /reach you/i,
];

export function isClosedAnswer(text: string): boolean {
  return CLOSED_ANSWER.some((re) => re.test(text));
}

function questionSentences(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => line.match(/[^.!?]*\?/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function normaliseQuestion(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

export function lintReply(text: string): ReplyIssue[] {
  const issues: ReplyIssue[] = [];
  const body = String(text ?? "");
  const questions = questionSentences(body);

  if (questions.length > 1) {
    issues.push({
      code: "multiple_questions",
      detail: questions.map((q) => q.slice(0, 40)).join(" | "),
    });
    const seen = new Set<string>();
    for (const q of questions) {
      const key = normaliseQuestion(q);
      if (seen.has(key)) {
        issues.push({ code: "double_ask", detail: q.slice(0, 60) });
      }
      seen.add(key);
    }
  }

  if (isClosedAnswer(body) && BOOKING_PROMPT.some((re) => re.test(body))) {
    issues.push({ code: "two_intents", detail: "closed answer + booking prompt" });
  }
  return issues;
}

/**
 * Concatenate a decision with an optional follow-up line.
 *
 * Returns the text to send plus the segment that was dropped (for the step log).
 * The rule: a closed answer never gets a second paragraph, because the second
 * paragraph is what turns a refusal into an instruction to keep booking.
 */
export function joinReplies(
  primary: string,
  follow: string | null | undefined,
): { text: string; dropped: string | null } {
  if (!follow || !follow.trim()) return { text: primary, dropped: null };
  if (isClosedAnswer(primary)) return { text: primary, dropped: follow.trim() };
  const joined = `${primary}${follow}`;
  // a join that would produce two questions is a splice, not a composition
  if (questionSentences(joined).length > 1) {
    return { text: primary, dropped: follow.trim() };
  }
  return { text: joined, dropped: null };
}

/**
 * R2.3 — acknowledgement + the question the user still has to answer.
 *
 * The complaint copy is "ownership sentence + one concrete fix question"
 * (phase 3B), and mid-booking it is appended to the pending booking question.
 * Two question prompts in one turn is a splice, and the question the booking
 * actually needs is the pending one — so the acknowledgement keeps its
 * ownership sentence and gives up its own question.
 */
export function composeInterruption(ack: string, pending: string): string {
  const head = String(ack ?? "").trim();
  const tail = String(pending ?? "").trim();
  if (!tail) return head;
  if (!head) return tail;
  if (!head.includes("?") || !tail.includes("?")) return `${head}\n\n${tail}`;
  const kept = head
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !sentence.includes("?"))
    .join(" ")
    .trim();
  return kept ? `${kept}\n\n${tail}` : tail;
}
