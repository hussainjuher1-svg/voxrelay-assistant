import "dotenv/config";
import { getDb, closeDb } from "../../src/db";
import { DbBookingStore } from "../../src/server/assistant/dialog/dbStore";

async function main() {
  const store = new DbBookingStore(getDb);
  const slot = process.argv[2] ?? "18:00";
  const booking = await store.create({
    service: "phone",
    language: "Bengali",
    date: "2026-12-20",
    time: slot,
    contact: "fatima.rahman@example.com",
    idempotencyKey: `live-notify|2026-12-20|${slot}`,
    name: "Fatima R.",
    urgent: false,
  });
  console.log(JSON.stringify({ reference: booking.id, date: booking.date, time: booking.time, contact: booking.contact }));
  await closeDb();
}
main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
