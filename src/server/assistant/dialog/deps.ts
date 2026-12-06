/**
 * Production dependencies for the dialog manager (Phase 3).
 * Imported only by the rules provider — unit tests inject their own deps
 * and never touch the database or the JSON booking file.
 */
import { getDb } from "@/db";
import { DbBookingStore } from "./dbStore";
import { createHandoff } from "../../handoffs/create";
import { knowledgeReply } from "../knowledge/answer";
import { dialogRateLimiter, type DialogDeps } from "./machine";
import { sanitizeUserText } from "./slots";

/** One store per process (the db client itself is a singleton). */
let sharedStore: DbBookingStore | null = null;
export function bookingStore(): DbBookingStore {
  if (!sharedStore) sharedStore = new DbBookingStore(getDb);
  return sharedStore;
}

export function defaultDialogDeps(): DialogDeps {
  return {
    store: bookingStore(),
    rateLimiter: dialogRateLimiter,
    knowledge: (query, previous) => {
      const answer = knowledgeReply(query, previous);
      return answer ? { text: answer.text, debug: answer.debug } : null;
    },
    handoff: async ({ reason, summary, conversationId }) => {
      // handoffs.conversationId is NOT NULL (FK) — without a conversation we
      // cannot file a ticket; the reply falls back to the button text.
      if (!conversationId) return null;
      try {
        // R1: handoff + outbox row in one transaction (see handoffs/create.ts)
        const created = await createHandoff(getDb(), {
          conversationId,
          // one column carries both: short machine reason + conversation summary
          reason: sanitizeUserText(`${reason}: ${summary}`, 500),
        });
        return created.id;
      } catch {
        // DB down — caller falls back to the button text
        return null;
      }
    },
  };
}
