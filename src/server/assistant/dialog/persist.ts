/**
 * P0 — dialog state persistence with optimistic locking.
 *
 * Dialog state (the booking slots, the topic trail, the pending question) lives
 * in `conversations.topic_trail`. Every turn reads it, runs the machine, and
 * writes it back. Two writers that both read version N and both write produce a
 * lost update: the second write wipes the first one's slot, and the user sees a
 * booking question they already answered.
 *
 * The fix is small on purpose. `state_version` is an integer on the row; a write
 * is `WHERE id = $1 AND state_version = $2` and it bumps the version. A writer
 * that loses the race changes nothing, logs `dialog.state_conflict`, and does
 * NOT retry with the fresh version — retrying would overwrite the state the
 * other writer just saved, which is the bug we are removing. The next turn
 * re-reads the row, so the surviving state is the one that continues.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { log } from "@/server/lib/logger";

export type SaveResult = {
  saved: boolean;
  /** The version in the row after a successful save; the caller's own on a loss. */
  version: number;
};

export async function saveDialogState(
  conversationId: string,
  state: Record<string, unknown> | unknown,
  expectedVersion: number,
): Promise<SaveResult> {
  const [row] = await getDb()
    .update(schema.conversations)
    .set({
      // jsonb column: drizzle hands the object to the driver, which encodes it.
      topicTrail: state as Record<string, unknown>,
      stateVersion: sql`${schema.conversations.stateVersion} + 1`,
    })
    .where(
      and(
        eq(schema.conversations.id, conversationId),
        eq(schema.conversations.stateVersion, expectedVersion),
      ),
    )
    .returning({ version: schema.conversations.stateVersion });

  if (!row) {
    log("dialog.state_conflict", { conversationId, expectedVersion });
    return { saved: false, version: expectedVersion };
  }
  return { saved: true, version: row.version };
}
