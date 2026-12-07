/**
 * R6 — burst demonstration: the same ten queued notifications, with the rate
 * limit off and then on. Nothing leaves the machine: the sender is a local
 * counter.
 *
 *   tsx scripts/outbox-burst.ts
 *
 * Rows are tagged with a marker and deleted at the end, so this is safe to run
 * against the development database.
 */
import "dotenv/config";
import { eq, sql } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";
import { drainOutbox, outboxDepth, rateLimitsFromEnv } from "../src/server/outbox/worker";

const MARK = `burst-${Date.now()}`;

async function seed(count: number): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .insert(schema.outbox)
    .values(
      Array.from({ length: count }, (_, i) => ({
        kind: "booking.created" as const,
        payload: { marker: MARK, to: `patient${i % 2}@example.com`, reference: `BK-BURST-${i}` },
        status: "pending" as const,
        attempts: 0,
      })),
    )
    .returning({ id: schema.outbox.id });
  return rows.map((r) => r.id);
}

async function run(label: string, rate: { perRun: number; perMinute: number; perDestination: number }) {
  const db = getDb();
  const ids = await seed(10);
  const attemptsByDestination = new Map<string, number>();
  let sends = 0;
  const out = await drainOutbox(db, {
    send: async (event) => {
      sends += 1;
      const to = String(event.payload.to);
      attemptsByDestination.set(to, (attemptsByDestination.get(to) ?? 0) + 1);
      return { ok: true as const, channel: "burst-sink" };
    },
    onlyIds: ids,
    rate,
    workerId: `burst-${label}`,
  });
  const depth = await outboxDepth(db);
  console.log(
    JSON.stringify(
      {
        label,
        rate,
        claimed: out.claimed,
        sent: out.sent,
        deferred: out.deferred,
        sendsAttempted: sends,
        perAddress: Object.fromEntries(attemptsByDestination),
        leftPending: out.claimed - out.sent,
        queuePendingTotal: depth.pending,
      },
      null,
      2,
    ),
  );
  await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
}

async function main() {
  const db = getDb();
  console.log(
    JSON.stringify({ envLimits: rateLimitsFromEnv(), maxAttempts: process.env.OUTBOX_MAX_ATTEMPTS ?? "5" }, null, 2),
  );
  await run("no-limits", { perRun: 1000, perMinute: 100_000, perDestination: 0 });
  await run("limited", { perRun: 3, perMinute: 60, perDestination: 1 });
  const leftovers = await db
    .select({ id: schema.outbox.id })
    .from(schema.outbox)
    .where(eq(schema.outbox.status, "pending"));
  console.log(JSON.stringify({ pendingRowsLeftForLater: leftovers.length }, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
