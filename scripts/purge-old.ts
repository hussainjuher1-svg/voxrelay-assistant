/**
 * Retention (§17, Phase 6): delete conversations older than RETENTION_DAYS.
 *
 *   npm run db:purge            # delete for real
 *   npm run db:purge -- --dry   # report what would be deleted
 *
 * Messages, feedback and handoffs cascade from the conversation row, so one
 * delete removes the whole chat. Run it from cron (daily is plenty).
 */
import "dotenv/config";
import { lt, sql } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";
import { assistantConfig } from "../src/server/assistant/config";

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function main() {
  const dry = process.argv.includes("--dry");
  const cutoff = daysAgo(assistantConfig.retentionDays);
  const db = getDb();

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.conversations)
    .where(lt(schema.conversations.createdAt, cutoff));

  console.log(
    `retention: ${assistantConfig.retentionDays} days · cutoff ${cutoff.toISOString()} · ${count} conversation(s)`,
  );

  if (dry) {
    console.log("dry run — nothing deleted");
    await closeDb();
    return;
  }
  if (count === 0) {
    await closeDb();
    return;
  }

  await db.delete(schema.conversations).where(lt(schema.conversations.createdAt, cutoff));
  console.log(`deleted ${count} conversation(s) and everything attached to them`);
  await closeDb();
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
