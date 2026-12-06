import "dotenv/config";
import { eq, sql } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";
import { drainOutbox } from "../src/server/outbox/worker";

async function main() {
  const db = getDb();
  const [row] = await db.insert(schema.outbox).values({
    kind: "booking.created",
    payload: { marker: "probe", reference: "BK-P-1" },
    status: "pending",
  }).returning({ id: schema.outbox.id });
  const id = row!.id;
  const r1 = await drainOutbox(db, { limit: 50, maxAttempts: 2, baseBackoffMs: 1, onlyIds: [id],
    send: async () => ({ ok: false, error: "webhook_http_500", retryable: true }) });
  console.log("drain1", r1);
  console.log((await db.select().from(schema.outbox).where(eq(schema.outbox.id, id)))[0]);
  await db.update(schema.outbox).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.outbox.id, id));
  const r2 = await drainOutbox(db, { limit: 50, maxAttempts: 2, baseBackoffMs: 1, onlyIds: [id],
    send: async () => ({ ok: false, error: "webhook_http_500", retryable: true }) });
  console.log("drain2", r2);
  console.log((await db.select().from(schema.outbox).where(eq(schema.outbox.id, id)))[0]);
  await db.execute(sql`delete from outbox where payload->>'marker' = 'probe'`);
  await closeDb();
}
main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
