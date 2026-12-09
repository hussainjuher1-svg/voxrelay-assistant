/**
 * The text of "find my booking" — the lookup and cancel flows.
 *
 * What moved here is exactly the part that is a function of a booking: given a
 * booking row, what sentence does the person read? That is `lookupReply` and the
 * status wording under it. Those have no state, no clock and no store, so they
 * can be called from a test with a literal booking object.
 *
 * What did NOT move, deliberately: `cancelTurn` and `lookupTurn`. They are
 * closures over the generator's own locals — `clean`, `state`, `push`,
 * `ask`, `callTool`, `toolCtx`, `retryLimit` — and lifting them out means
 * passing ten values in and threading mutations back out. That is a rewrite, and
 * a rewrite under a "zero drift" brief is how the drift gets in. The seam is the
 * sentence; the sentence moved.
 */
import { formatSlot } from "../datetime";
import { maskContact } from "../slots";

/** A booking as the lookup flow renders it. */
export type LookupBooking = {
  id: string;
  service: string;
  language: string;
  date: string;
  time: string;
  contact: string;
  status: string;
};

/**
 * The status clause. "submitted — waiting for an interpreter" is the honest
 * default: an unknown status is not a confirmed one, and telling someone their
 * booking is confirmed when the row says otherwise is the worst direction to
 * guess in.
 */
export function bookingStatusLabel(status: string): string {
  return status === "assigned"
    ? "confirmed — an interpreter is assigned"
    : status === "cancelled"
      ? "cancelled"
      : "submitted — waiting for an interpreter";
}

/**
 * "Found booking BK-…: video, English and Bengali, Mon 8 Dec 10:00, contact
 * a•••@example.com — confirmed …"
 *
 * The contact is masked here, not by the caller: the lookup answer is the one
 * place a stored contact is read back out, and masking it at the point of
 * rendering means no future caller can forget to.
 */
export function lookupReply(b: LookupBooking): string {
  const when = formatSlot(b.date, b.time);
  return (
    `Found booking ${b.id}: ${b.service}, ${b.language}, ${when}, contact ${maskContact(b.contact)} — ${bookingStatusLabel(b.status)}.\n\n` +
    `You can say "change time" or "change language" to update it, or "cancel" to cancel it.`
  );
}
