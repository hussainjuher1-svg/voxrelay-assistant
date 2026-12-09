/**
 * Two questions the booking flow asks about a message, as pure predicates.
 *
 * Both used to be closures inside `runDialog`, reading `state` and `clean` from
 * the enclosing scope. Neither needed to: each is a function of the message and
 * of the slot that is currently open, and nothing else. Pulling them out here
 * keeps `machine.ts` from growing every time the flow learns to tell an answer
 * from a question, and lets the deterministic tests exercise the shapes without
 * driving a whole booking.
 */
import type { AwaitTarget } from "../state";
import { isServiceQuestion } from "../../rules/precedence";
import {
  isContactSlotAnswer,
  isDateSlotAnswer,
  isSlotInterruption,
  isTimeSlotAnswer,
} from "../flows/slotIntents";

/**
 * Is the open slot's message an answer, or is it a question of its own?
 *
 * The shapes the slot can honestly accept are narrow (a language name, a
 * service word, a date, a time, a contact detail); everything that asks for
 * information instead is treated as an interruption. The shapes themselves live
 * in ../flows/slotIntents so the zone policy can ask the same question, and the
 * two can never disagree about what an answer is.
 *
 * Slots with no honest reader fall through to `false`: a message the flow cannot
 * misread is not an interruption, and handling it as one would be a new way to
 * drop a booking.
 */
export function shouldAnswerAsQuestion(
  text: string,
  awaiting: AwaitTarget,
  pendingQuestion?: string | null,
): boolean {
  const clean = String(text ?? "").trim();
  const opts = { lastQuestion: pendingQuestion };
  if (awaiting === "language" || awaiting === "language_on_request") {
    /* A question that HAPPENS to be made of language names is still an answer —
     * "do you have french" is handled by the language turn, not here. */
    return isSlotInterruption(clean, opts);
  }
  if (awaiting === "service" || awaiting === "duration") {
    return isSlotInterruption(clean, opts);
  }
  if (awaiting === "setting" || awaiting === "timezone") {
    return isSlotInterruption(clean, opts);
  }
  if (awaiting === "date") return !isDateSlotAnswer(clean);
  if (awaiting === "time") return !isTimeSlotAnswer(clean);
  if (awaiting === "contact") return !isContactSlotAnswer(clean);
  return false;
}

/**
 * Is this message a question about the SERVICE, asked mid-flow?
 *
 * The distinctions that matter are the ones the retrieval path got wrong:
 * a bare definition frame ("what is") belongs to the knowledge route rather
 * than this one, a channel word while the contact field is open is an ANSWER
 * about contact, and two words are not a question about the service.
 */
export function looksLikeServiceQuestion(
  text: string,
  awaiting: AwaitTarget,
): boolean {
  const value = String(text ?? "").trim();
  if (!isServiceQuestion(value)) return false;
  /* a bare definition frame is the R7 A5 slip, not a service question */
  if (
    /^(?:what\s+is|what's|whats|what\s+does|what\s+are|explain|define|definition\s+of|tell\s+me\s+about)[\s?.!]*$/i.test(
      value,
    )
  ) {
    return false;
  }
  /* "can i use email" while the contact field is open is an ANSWER about
   * contact — the no-show paragraph in front of "No problem, email works too."
   * is exactly the splice this guard must not create */
  if (awaiting === "contact" && /\b(?:email|e-mail|phone|number|call|text)\b/i.test(value)) {
    return false;
  }
  /* two words is not a question about the service */
  return value.split(/\s+/).filter(Boolean).length >= 3;
}
