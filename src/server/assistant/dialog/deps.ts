/**
 * Production dependencies for the dialog manager (Phase 3).
 * Imported only by the rules provider — unit tests inject their own deps
 * and never touch the database or the JSON booking file.
 */
import { getDb, schema } from "@/db";
import { jsonBookingStore } from "./store";
import { knowledgeReply } from "../knowledge/answer";
import { dialogRateLimiter, type DialogDeps } from "./machine";
import { sanitizeUserText } from "./slots";

export function defaultDialogDeps(): DialogDeps {
  return {
    store: jsonBookingStore(),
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
        const db = getDb();
        const rows = await db
          .insert(schema.handoffs)
          .values({
            conversationId,
            // one column carries both: short machine reason + conversation summary
            reason: sanitizeUserText(`${reason}: ${summary}`, 500),
            status: "open",
          })
          .returning({ id: schema.handoffs.id });
        return rows[0]?.id ?? null;
      } catch {
        // DB down — caller falls back to the button text
        return null;
      }
    },
  };
}
