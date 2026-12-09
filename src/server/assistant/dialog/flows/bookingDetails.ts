/**
 * "That whole message is a booking, not an answer to my question."
 *
 * A person who writes "video, French to Bengali, tomorrow at 3pm,
 * me@example.com" in one breath has answered four slot questions at once. The
 * flow asks one at a time, so a message that fills several slots has to be
 * recognised before it is fed to the single-slot reader — otherwise it either
 * lands in the wrong field or gets re-asked.
 *
 * Pure: text and a clock in, a boolean out. It lived as a closure inside
 * `runDialog` only because it needed `clean` and `now`, and both arrive as
 * arguments here.
 */
import { contactOf, extractSlots } from "../slots";

/**
 * Does this message carry enough of a booking to treat it as one message with
 * several answers?
 *
 * Three filled slots is a booking; two is a booking only when one of them is a
 * "when/where to reach" slot, because "french and video" is a service choice
 * and a language, not a whole request.
 */
export function looksLikeBookingDetails(text: string, now: Date): boolean {
  const { slots } = extractSlots(String(text ?? ""), now, {
    expectsContact: true,
    expectsLanguage: true,
  });
  const contact = contactOf(slots);
  const found = [
    slots.service,
    slots.language,
    slots.date,
    slots.time,
    slots.durationMinutes,
    contact,
  ].filter((v) => v !== undefined && v !== null && v !== "").length;
  const hasWhen = Boolean(slots.date || slots.time || contact);
  return found >= 3 || (found >= 2 && hasWhen);
}
