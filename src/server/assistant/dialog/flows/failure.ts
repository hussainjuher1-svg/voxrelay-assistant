/**
 * WHAT A TURN SAYS WHEN THE ENGINE ITSELF FAILS.
 *
 * A knowledge-base problem — an unreadable file, a corrupt front matter, a
 * checkout from before the parser handled CRLF — used to be fatal to the turn.
 * The definition path called `getKnowledge()` directly, outside any tool guard,
 * so the throw left `runDialog`, left the provider, and ended the SSE stream
 * with a generic error: the user's turn produced no reply and no state save.
 *
 * The cause is fixed where it belongs (`knowledge/loader.ts` degrades to an empty
 * index and logs once), and this is the last line: a decision that throws becomes
 * a sentence a person can act on.
 *
 * The wording is deliberately borrowed rather than invented. A failed knowledge
 * lookup IS a miss, so it gets the miss's own sentence — "isn't in the approved
 * material, and I won't guess", with the human offer attached — instead of a new
 * apology the user has to interpret. Only if even THAT cannot be produced (the
 * miss helper itself is broken) does it fall back to a plain handover.
 */
export type FailureDecision =
  | { kind: "reply"; text: string; action: string; fullText: true }
  | { kind: "handoff"; reason: string; apology: string; action: string };

export const ENGINE_FAILED_APOLOGY =
  "Sorry — something went wrong on my side, and I don't want to guess. " +
  "I've passed this to the team, and you can try that again in a moment.";

/**
 * `missReply` is injected so this stays pure and testable: the machine passes
 * `knowledgeMissReply`, which needs the knowledge base and therefore can throw.
 */
export function engineFailureDecision(
  missReply: () => string,
): FailureDecision {
  try {
    return {
      kind: "reply",
      text: missReply(),
      action: "knowledge_miss",
      fullText: true,
    };
  } catch {
    return {
      kind: "handoff",
      reason: "internal_error",
      apology: ENGINE_FAILED_APOLOGY,
      action: "reply",
    };
  }
}

/** A log-safe one-liner for an unknown thrown value. */
export function errText(err: unknown, max = 240): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, max);
}

/**
 * Tools that only READ.
 *
 * `search_knowledge` is the only member today. `check_availability` and
 * `get_booking` are reads in the literal sense, but they are only ever called
 * from inside a booking flow, where the flow has to stop and a person has to
 * pick it up — so they keep the ticket behaviour deliberately.
 *
 * The run loop asks this to decide whether a failure is the user's problem (a
 * write that may or may not have landed) or ours (a lookup that returned
 * nothing). See the block above for why that distinction decides a ticket.
 */
const READ_TOOLS = new Set(["search_knowledge"]);

export function isReadTool(tool: string): boolean {
  return READ_TOOLS.has(tool);
}
