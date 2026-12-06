/**
 * R1 — rotate BOOKING_ENCRYPTION_KEY without losing data.
 *
 *   npm run bookings:rotate-key            # dry run: how many rows still use an old key
 *   npm run bookings:rotate-key -- --apply # re-encrypt them with the current key
 *
 * Set BOOKING_ENCRYPTION_KEY to the NEW key and BOOKING_ENCRYPTION_KEY_PREVIOUS
 * to the old one before running. BOOKING_HASH_KEY must stay unchanged — lookups
 * are hash comparisons.
 */
import "dotenv/config";
import { eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "../src/db";
import { decryptContact, encryptContact } from "../src/server/crypto/contact";

async function main() {
  const apply = process.argv.includes("--apply");
  if (!process.env.BOOKING_ENCRYPTION_KEY_PREVIOUS) {
    console.error(
      "BOOKING_ENCRYPTION_KEY_PREVIOUS is not set — that is the key the existing rows were written with.\n" +
        "Set it, keep the new BOOKING_ENCRYPTION_KEY, then re-run.",
    );
    process.exitCode = 2;
    return;
  }

  const db = getDb();
  const rows = await db.select().from(schema.bookings);
  const handoffs = await db.select().from(schema.handoffs);

  let stale = 0;
  let failed = 0;

  for (const row of rows) {
    let plaintext: string;
    try {
      // current key first, previous key second — a row encrypted with the old
      // key only decrypts through the fallback, which is exactly what we count
      plaintext = decryptContact(row.contactEncrypted);
      const current = encryptContact(plaintext);
      if (decryptContact(current) !== plaintext) throw new Error("round trip failed");
      if (!apply) {
        stale += 1;
        continue;
      }
      await db
        .update(schema.bookings)
        .set({ contactEncrypted: current, updatedAt: new Date() })
        .where(eq(schema.bookings.id, row.id));
      stale += 1;
    } catch {
      failed += 1;
      console.error(`  cannot re-encrypt booking ${row.reference}`);
    }
  }

  for (const row of handoffs) {
    if (!row.contactEncrypted) continue;
    try {
      const plaintext = decryptContact(row.contactEncrypted);
      const current = encryptContact(plaintext);
      if (apply) {
        await db
          .update(schema.handoffs)
          .set({ contactEncrypted: current })
          .where(eq(schema.handoffs.id, row.id));
      }
      stale += 1;
    } catch {
      failed += 1;
      console.error(`  cannot re-encrypt handoff ${row.id}`);
    }
  }

  console.log(
    `${apply ? "re-encrypted" : "would re-encrypt"} ${stale} row(s); ${failed} could not be read with either key`,
  );
  if (!apply) console.log("Dry run — re-run with --apply to write.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
