import "dotenv/config";
import { eq } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";
import { DbBookingStore } from "../src/server/assistant/dialog/dbStore";

async function main() {
  const store = new DbBookingStore(getDb);
  await getDb().delete(schema.bookings).where(eq(schema.bookings.date, "2031-05-01"));
  const b = await store.create({ service: "phone", language: "Bengali", date: "2031-05-01", time: "09:00", contact: "a@example.com", idempotencyKey: "p1" });
  console.log("created", b.id, b.status);
  const c = await store.cancel(b.id, "a@example.com");
  console.log("cancel", c?.status);
  const rows = await getDb().select({ status: schema.bookings.status, time: schema.bookings.time }).from(schema.bookings).where(eq(schema.bookings.date, "2031-05-01"));
  console.log(rows);
  const again = await store.create({ service: "phone", language: "Bengali", date: "2031-05-01", time: "09:00", contact: "b@example.com", idempotencyKey: "p2" });
  console.log("rebook", again.id);
  await getDb().delete(schema.bookings).where(eq(schema.bookings.date, "2031-05-01"));
  await closeDb();
}
main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
