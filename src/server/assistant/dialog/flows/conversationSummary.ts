/**
 * The one-paragraph state note attached to a handover ticket.
 *
 * The person picking the conversation up needs to know where the bot got stuck
 * — which flow, which slot, what was already collected, how many times it
 * failed, and what was last said. That is a function of the dialog state and the
 * last three user messages, and of nothing else, so it is a pure function here
 * rather than a closure in `runDialog` that reads `state` through the scope.
 *
 * `sanitizeUserText` bounds every user-derived string (the summary goes into a
 * ticket, and the person reading it should not receive 500 words of anything).
 */
import { sanitizeUserText } from "../slots";
import { describeFields } from "./booking";
import type { BookingFields } from "../slots";

export type ConversationSummaryInput = {
  history: string[];
  flow: string;
  awaiting: string;
  fields: BookingFields;
  lastIntent: string;
  unknownCount: number;
  frustrationCount: number;
  handoffState?: string;
  handoffTicket?: string | null;
};

export function summariseConversation(input: ConversationSummaryInput): string {
  const recent = (input.history ?? [])
    .slice(-3)
    .map((h) => sanitizeUserText(h, 60))
    .join(" | ");
  return sanitizeUserText(
    `flow=${input.flow}; awaiting=${input.awaiting}; fields: ${describeFields(input.fields)}; lastIntent=${input.lastIntent}; unknowns=${input.unknownCount}; frustrations=${input.frustrationCount}; handoff=${input.handoffState ?? "none"}${input.handoffTicket ? `:${input.handoffTicket}` : ""}; recent: ${recent}`,
    500,
  );
}
