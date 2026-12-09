/**
 * WHO GETS TO ANSWER THIS TURN — the rules engine, or the model?
 *
 * This is the rules-first gate. It is deliberately separate from the zone
 * classifier because the two answer different questions:
 *
 *   zones.ts        "how much freedom may a model have here, and must it cite?"
 *   gating.ts       "has the deterministic engine already SAID the last word?"
 *
 * WHY THIS FILE EXISTS
 * The orchestrator used to derive the second answer from the first:
 *
 *     useDeterministic = !providerIsModel || !mayConsultModel(zone.zone)
 *
 * which conflates two things. "A model may not be consulted" is true for Zone 1
 * and false everywhere else — including for a greeting, an open-ended question
 * and the third unrecognised message in a row. With that expression in place a
 * model deployment answered casual chat with canned lines (or, worse, with a
 * fallback-handoff apology) and the reviewer's conclusion was the correct one:
 *
 *     "the rules engine hijacked Zone 2 and Zone 3."
 *
 * The turn's own outcome is the missing fact. The dialog engine knows whether it
 * wrote a booking, took a slot answer, refused on safety grounds, or simply
 * produced a greeting it could have produced any day — and `DialogTurnKind` now
 * carries that verdict out. `shouldSettleModel()` combines it with the zone:
 *
 *   SETTLED (rules answer verbatim)                 REACHES THE MODEL (Zone 2/3)
 *   ------------------------------------------      ---------------------------
 *   Zone 1: emergency, diagnosis, medicine,         greetings, thanks, mood
 *           clinical advice, pricing, the 74-       casual chat and open-ended
 *           language claim, cancellation RULES,     prompts ("tell me something
 *           booking references, human escalation    interesting")
 *   an active booking/cancel DB write               a knowledge question (Zone 2
 *   a slot answer in an active flow (the next       or an honest miss)
 *   turn is a write)                                a question asked mid-flow
 *   a safety refusal (probe, other script)          (interruption — slot kept)
 *
 * WHAT MUST NEVER CHANGE: with `LLM_PROVIDER=auto` or `rules` there is no model
 * to reach, so the deterministic reply IS the answer and none of the above is
 * consulted. Every deterministic gate (eval, goldens, question bank) runs in
 * exactly that configuration, and `shouldSettleModel` is not on that path.
 */
import type { DialogTurnKind } from "../../dialog/machine";
import type { ZoneDecision } from "./zones";

export type SettleVerdict = {
  settled: boolean;
  /**
   * Machine-readable reason, carried into the turn log. Values:
   *   zone-1:<reason>   the policy locked the turn
   *   booking-write     the turn wrote to the bookings table
   *   flow-step         a slot answer in an active flow (the next turn is a write)
   *   safety            a safety/probe refusal the model must not rephrase
   *   model             nothing settled it — the model may answer
   */
  reason: string;
};

/** A safe default for callers that have no dialog outcome (a direct provider). */
export const UNSETTLED_TURN: DialogTurnKind = {
  slotInterrupted: false,
  wroteBooking: false,
  settledBy: "none",
};

/**
 * Should the deterministic answer stand, even though a model is available?
 *
 * Only the four cases in the header settle. Everything else — including an
 * `unknown` turn and a fallback handoff — is left to the model, because a model
 * that is allowed to answer "hi" but not "hello, what's this about?" is not a
 * natural conversation; it is a coin flip.
 */
export function shouldSettleModel(opts: {
  zone: ZoneDecision;
  turn: DialogTurnKind;
}): SettleVerdict {
  const { zone, turn } = opts;

  /* 1. The policy lock. Zone 1 is a decision, not a suggestion. */
  if (zone.locked) {
    return { settled: true, reason: `zone-1:${zone.reason}` };
  }

  /* 2. A database write already happened this turn. */
  if (turn.wroteBooking) return { settled: true, reason: "booking-write" };

  /* 3. An answer to a slot in an active flow. The reply IS the next question,
   *    and a model writing prose over an open slot breaks the flow. An
   *    INTERRUPTION is the opposite case and must never settle here. */
  if (turn.settledBy === "booking-step" && !turn.slotInterrupted) {
    return { settled: true, reason: "flow-step" };
  }

  /* 4. A safety refusal or an emergency. Rephrasing "call 999 now" is not a
   *    style choice, and the same goes for a booking step whose reply is a
   *    safety line (the engine reports those as `safety` too). */
  if (turn.settledBy === "safety") return { settled: true, reason: "safety" };

  /* 5. The engine answered from its own approved material, with the `Source:`
   *    line attached. Re-writing that through a model can only blur the
   *    citation, and the citation is the point of a grounded answer. A MISS is
   *    the opposite case: it is exactly what a model can improve, and it is
   *    reported as settledBy "none", so it reaches the model. */
  if (turn.settledBy === "linked") return { settled: true, reason: "linked-answer" };

  return { settled: false, reason: "model" };
}
