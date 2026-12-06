/**
 * Retention (§17, Phase 6 / R1 task 6) — one job, every table that holds
 * user data:
 *
 *   conversations   older than RETENTION_DAYS  (messages, feedback, handoffs,
 *                   unknown_queue and retrieval_logs cascade from it)
 *   bookings        older than RETENTION_DAYS  (a booking outlives its chat —
 *                   the chat is deleted after 90 days, the booking row keeps
 *                   its own clock so a reference still works while it matters)
 *   outbox          sent/failed rows older than RETENTION_DAYS
 *   audit_log       older than AUDIT_RETENTION_DAYS (default 365) — admin
 *                   actions stay 4× longer than visitor data
 *
 *   npm run db:purge             # dry run: per-table counts only
 *   npm run db:purge -- --apply  # delete
 *
 * The dry run is the default on purpose: a retention job that deletes on a typo
 * is worse than one that needs a flag.
 */
import "dotenv/config";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";
import { assistantConfig } from "../src/server/assistant/config";

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

export type PurgeCounts = {
  conversations: number;
  messages: number;
  feedback: number;
  handoffs: number;
  unknownQueue: number;
  bookings: number;
  outbox: number;
  auditLog: number;
};

export async function purgeCounts(
  db: ReturnType<typeof getDb>,
  cutoff: Date,
  auditCutoff: Date,
): Promise<PurgeCounts> {
  const iso = cutoff.toISOString();
  const [{ n: conversations }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.conversations)
    .where(lt(schema.conversations.createdAt, cutoff));

  const [{ n: messages }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.messages)
    .where(
      sql`${schema.messages.conversationId} in (select id from conversations where created_at < ${iso}::timestamptz)`,
    );

  const [{ n: feedback }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.feedback)
    .where(
      sql`${schema.feedback.conversationId} in (select id from conversations where created_at < ${iso}::timestamptz)`,
    );

  const [{ n: handoffs }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.handoffs)
    .where(
      sql`${schema.handoffs.conversationId} in (select id from conversations where created_at < ${iso}::timestamptz)`,
    );

  const [{ n: unknownQueue }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.unknownQueue)
    .where(lt(schema.unknownQueue.createdAt, cutoff));

  const [{ n: bookings }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.bookings)
    .where(lt(schema.bookings.createdAt, cutoff));

  const [{ n: outbox }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.outbox)
    .where(
      and(
        inArray(schema.outbox.status, ["sent", "failed"]),
        lt(schema.outbox.createdAt, cutoff),
      ),
    );

  const [{ n: auditLog }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.auditLog)
    .where(lt(schema.auditLog.createdAt, auditCutoff));

  return {
    conversations,
    messages,
    feedback,
    handoffs,
    unknownQueue,
    bookings,
    outbox,
    auditLog,
  };
}

export async function runPurge(
  db: ReturnType<typeof getDb>,
  cutoff: Date,
  auditCutoff: Date,
): Promise<PurgeCounts> {
  const counts = await purgeCounts(db, cutoff, auditCutoff);
  await db.transaction(async (tx) => {
    // children first, so nothing depends on a deleted conversation
    await tx.delete(schema.unknownQueue).where(lt(schema.unknownQueue.createdAt, cutoff));
    await tx.delete(schema.outbox).where(
      and(
        inArray(schema.outbox.status, ["sent", "failed"]),
        lt(schema.outbox.createdAt, cutoff),
      ),
    );
    await tx.delete(schema.bookings).where(lt(schema.bookings.createdAt, cutoff));
    await tx.delete(schema.conversations).where(lt(schema.conversations.createdAt, cutoff));
    await tx.delete(schema.auditLog).where(lt(schema.auditLog.createdAt, auditCutoff));
  });
  return counts;
}

async function main() {
  // `--dry` is still accepted (and wins) so an old cron entry cannot delete by
  // accident; deletion needs the explicit `--apply`.
  const apply =
    process.argv.includes("--apply") && !process.argv.includes("--dry");
  const cutoff = daysAgo(assistantConfig.retentionDays);
  const auditDays = Number.parseInt(process.env.AUDIT_RETENTION_DAYS ?? "365", 10);
  const auditCutoff = daysAgo(Number.isFinite(auditDays) ? auditDays : 365);
  const db = getDb();

  console.log(
    `retention: ${assistantConfig.retentionDays} days (visitor data), ${auditDays} days (audit log)`,
  );
  console.log(`cutoff:   ${cutoff.toISOString()}`);
  console.log(`mode:     ${apply ? "APPLY (rows will be deleted)" : "DRY RUN (nothing is deleted)"}`);
  console.log("");

  const counts = apply
    ? await runPurge(db, cutoff, auditCutoff)
    : await purgeCounts(db, cutoff, auditCutoff);

  const label: Record<keyof PurgeCounts, string> = {
    conversations: "conversations",
    messages: "messages",
    feedback: "feedback",
    handoffs: "handoffs",
    unknownQueue: "unknown_queue",
    bookings: "bookings",
    outbox: "outbox (sent/failed)",
    auditLog: "audit_log",
  };
  for (const key of Object.keys(counts) as Array<keyof PurgeCounts>) {
    console.log(`  ${label[key].padEnd(20)} ${counts[key]}`);
  }
  console.log("");
  if (!apply) {
    console.log("Dry run — re-run with --apply to delete these rows.");
  } else {
    console.log("Deleted. Children cascade from conversations.");
  }
  await closeDb();
}

// only run when called directly (tests import runPurge/purgeCounts)
if (process.argv[1] && /purge-old\.ts$/.test(process.argv[1])) {
  main().catch(async (e) => {
    console.error(e);
    await closeDb();
    process.exit(1);
  });
}
