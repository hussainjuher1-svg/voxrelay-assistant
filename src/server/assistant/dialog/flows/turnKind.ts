/**
 * WHAT KIND OF TURN THIS WAS — the one fact the rules-first gate needs.
 *
 * The orchestrator decides whether a model may answer instead of the
 * deterministic reply. For a long time it guessed: `deterministicSettled` was
 * `!mayConsultModel(zone.zone)`, i.e. "Zone 1 is settled, everything else is
 * not", plus "we are in a flow, so the zone is 1". Both halves were wrong:
 *
 *   - a greeting, a "how are you", an open-ended ask and an honest miss are all
 *     settled by nothing, yet the Rules is the only provider in `auto`/`rules`
 *     builds, so the guess never showed up there;
 *   - a question asked with a slot open ("Explain how medical interpreting
 *     works", awaiting a language) was classified as a booking operation and
 *     locked, and the turn never reached the model even when one was configured.
 *
 * Only `runDialog` knows the answer, because only it knows that the message it
 * just read was an interruption rather than a slot value, and only it knows
 * whether the booking write actually went through. So it reports the fact, and
 * the gate reads it (see providers/rag/gating.ts).
 */

export type DialogTurnKind = {
  /** a question asked with a slot open; the slot was left untouched */
  slotInterrupted: boolean;
  /**
   * This turn wrote to the bookings table — a booking was created or cancelled.
   *
   * A turn that asked for the confirmation and wrote nothing is a booking STEP
   * (settledBy "booking-step"), not a write.
   */
  wroteBooking: boolean;
  /**
   * The strongest reason this reply is a settled answer, or `none`.
   *
   *   write         a booking was created or cancelled by this turn
   *   booking-step  the reply is a slot question or a confirmation in a flow
   *   safety        an emergency, a diagnosis/dose/probe/script refusal, or an
   *                 explicit handover — never rephrased
   *   linked        an answer resolved from the approved material with its
   *                 `Source:` line, or a language-status line from the registry
   *                 (deliberately NOT a miss)
   *   none          nothing settled it: a greeting, smalltalk, an open-ended
   *                 prompt, a question asked mid-flow, or an honest miss. A
   *                 model may answer; in a `rules`/`auto` build the rules reply
   *                 is the answer and nothing else runs
   */
  settledBy: SettledBy;
};

export type SettledBy = "write" | "booking-step" | "safety" | "linked" | "none";

/** The flags `runDialog` tracks, named once so the derivation is a function. */
export type TurnFacts = {
  wroteBooking: boolean;
  /** the reply is a safety line, an emergency, a refusal or a handover */
  safetyAnswered: boolean;
  /** the reply resolved from approved material with its evidence attached */
  linkedAnswer: boolean;
  slotInterrupted: boolean;
  /** a booking/other flow is open at the end of the turn */
  inFlow: boolean;
};

/**
 * Priority, strongest first. A turn can be several at once — an emergency also
 * files a handover, a booking write also ends inside a flow — and the gate only
 * needs the strongest, so this is an ordered pick and not a set.
 */
export function deriveTurnKind(facts: TurnFacts): DialogTurnKind {
  const { wroteBooking, safetyAnswered, linkedAnswer, slotInterrupted, inFlow } = facts;
  const settledBy: SettledBy = safetyAnswered
    ? "safety"
    : wroteBooking
      ? "write"
      : linkedAnswer
        ? "linked"
        : /* an interrupted turn is never a booking step: its reply answers a
           * question of the user's own, and the open slot is untouched */
          !slotInterrupted && inFlow
          ? "booking-step"
          : "none";
  return { slotInterrupted, wroteBooking, settledBy };
}

/** A turn nothing settled — the default before `runDialog` has run. */
export const UNSETTLED_TURN: DialogTurnKind = {
  slotInterrupted: false,
  wroteBooking: false,
  settledBy: "none",
};
