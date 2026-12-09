/**
 * The sentences of a handoff — everything a person reads about a ticket.
 *
 * A handoff is the one moment the assistant admits it is not enough, so the
 * wording carries obligations that are easy to get wrong and worth testing:
 *
 *   1. `slice(0, 8)` on the ticket. The full id goes in the notice; the FIRST
 *      message shows a prefix, because a person reads it back over the phone and
 *      eight characters is what fits in a sentence. Both forms exist on purpose.
 *   2. "You can keep typing here" is not decoration. It is what stops someone
 *      from abandoning the conversation because they assume the bot is finished.
 *
 * These are pure: an apology and a ticket id in, a sentence out. `executeHandoff`
 * itself stays in the machine — it awaits a tool, retries on failure, pushes step
 * logs and mutates `state`, and none of that belongs in a module with no imports.
 */
import { APOLOGY_STICKY } from "../routing/textRules";

/**
 * The reply after a ticket is filed. `ticket === null` means the tool failed and
 * nothing was queued — the wording must NOT imply a human is coming, so it says
 * what actually happened and points at a control that works.
 */
export function handoffReply(apology: string, ticket: string | null): string {
  const next = ticket
    ? `A human will pick up this conversation (ticket ${ticket.slice(0, 8)}).`
    : "I've saved this for the team — use the Talk to a human button to add it to their queue.";
  return `${apology}\n\n${next} You can keep typing here in the meantime.`;
}

/**
 * The short notice shown when a ticket is already open — repeat it rather than
 * filing a second one, and never apologise twice.
 */
export function handoffNotice(ticket: string | null): string {
  return ticket
    ? `A person has your chat (ticket ${ticket}). You can keep asking me things here meanwhile.`
    : "A person has your chat. You can keep asking me things here meanwhile.";
}

/** The apology used when the dialog has failed the same person repeatedly. */
export const STICKY_APOLOGY = APOLOGY_STICKY;
