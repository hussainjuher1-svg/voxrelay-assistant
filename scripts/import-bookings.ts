/**
 * Phase R1 — one-time import: data/bookings.json → bookings table.
 *
 *   npm run bookings:import                     # dry run (prints what would happen)
 *   npm run bookings:import -- --apply          # writes, then prints a summary
 *
 * Rules:
   *  - the JSON file is never modified or deleted by this script
   *  - contacts are encrypted on the way in (see src/server/crypto/contact.ts)
   *  - re-running is safe: a row whose reference already exists is skipped
   *  - a row that cannot be imported is reported with its reference and reason,
 *    never silently dropped
 */
import "dotenv/config";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";
import {
  encryptContact,
  hashContact,
  contactCryptoStatus,
} from "../src/server/crypto/contact";
import { maskContact } from "../src/server/assistant/dialog/slots";

type LegacyBooking = {
  id?: string;
  conversationId?: string;
  service?: string;
  language?: string;
  date?: string;
  time?: string;
  durationMinutes?: number | null;
  contact?: string;
  name?: string;
  status?: string;
  idempotencyKey?: string;
  createdAt?: string;
  cancelledAt?: string;
  setting?: string;
  specialty?: string;
  notes?: string;
  timezone?: string;
  urgent?: boolean;
  languageOnRequest?: boolean;
};

const STATUSES = new Set(["submitted", "assigned", "cancelled"]);

function normaliseStatus(raw: string | undefined): "submitted" | "assigned" | "cancelled" {
  // Phase 3D renamed "confirmed" → "submitted"
  if (raw === "confirmed") return "submitted";
  if (raw && STATUSES.has(raw)) return raw as "submitted" | "assigned" | "cancelled";
  return "submitted";
}

function dateOrNull(value: string | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const file = path.join(process.cwd(), "data", "bookings.json");

  if (!existsSync(file)) {
    console.log(`No ${path.relative(process.cwd(), file)} — nothing to import.`);
    return;
  }

  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(raw)) {
    throw new Error("data/bookings.json is not a JSON array");
  }
  const rows = raw as LegacyBooking[];

  const cryptoStatus = contactCryptoStatus();
  if (!cryptoStatus.canWrite) {
    throw new Error(
      "contact encryption is not configured (BOOKING_ENCRYPTION_KEY / BOOKING_HASH_KEY) — refusing to import plaintext contacts",
    );
  }

  console.log(
    `Import ${path.relative(process.cwd(), file)}: ${rows.length} record(s), mode=${apply ? "APPLY" : "DRY RUN"}`,
  );

  const db = getDb();
  const seenRefs = new Set<string>();
  let imported = 0;
  let skipped = 0;
  const failures: Array<{ reference: string; reason: string }> = [];

  for (const [index, row] of rows.entries()) {
    const reference = (row.id ?? "").trim();
    if (!reference) {
      failures.push({ reference: `#${index}`, reason: "missing id/reference" });
      continue;
    }
    if (seenRefs.has(reference)) {
      skipped += 1;
      console.log(`  skip ${reference}: duplicate inside the file`);
      continue;
    }
    seenRefs.add(reference);

    if (!row.contact || !row.contact.trim()) {
      failures.push({ reference, reason: "missing contact" });
      continue;
    }
    if (!row.date || !row.time || !row.service || !row.language) {
      failures.push({ reference, reason: "missing date/time/service/language" });
      continue;
    }

    const existing = await db
      .select({ id: schema.bookings.id })
      .from(schema.bookings)
      .where(eq(schema.bookings.reference, reference))
      .limit(1);
    if (existing.length > 0) {
      skipped += 1;
      console.log(`  skip ${reference}: already in the database`);
      continue;
    }

    const values = {
      reference,
      conversationId: null, // legacy conversations lived in a JSON file, not in Postgres
      service: row.service,
      language: row.language,
      languageOnRequest: row.languageOnRequest === true,
      date: row.date,
      time: row.time,
      durationMinutes: row.durationMinutes ?? null,
      contactEncrypted: encryptContact(row.contact),
      contactHash: hashContact(row.contact),
      contactMasked: maskContact(row.contact),
      name: row.name ?? null,
      setting: row.setting ?? null,
      specialty: row.specialty ?? null,
      notes: row.notes ?? null,
      timezone: row.timezone ?? null,
      urgent: row.urgent === true,
      status: normaliseStatus(row.status),
      idempotencyKey: row.idempotencyKey ?? null,
      createdAt: dateOrNull(row.createdAt) ?? undefined,
      cancelledAt: dateOrNull(row.cancelledAt),
    };

    if (!apply) {
      console.log(
        `  would import ${reference}  ${values.date} ${values.time}  ${values.status}  contact=${values.contactMasked}`,
      );
      imported += 1;
      continue;
    }

    try {
      await db.insert(schema.bookings).values(values);
      imported += 1;
      console.log(`  imported ${reference}  ${values.date} ${values.time}  ${values.status}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({
        reference,
        reason: message.includes("bookings_live_slot_uq")
          ? "slot already booked by another live booking"
          : message.slice(0, 200),
      });
    }
  }

  console.log("");
  console.log(`Summary: ${imported} imported, ${skipped} skipped, ${failures.length} failed`);
  for (const f of failures) console.log(`  FAILED ${f.reference}: ${f.reason}`);
  if (!apply && imported > 0) {
    console.log("Dry run only — re-run with --apply to write these rows.");
  }
}

main()
  .then(async () => {
    await closeDb();
  })
  .catch(async (err) => {
    console.error(err);
    await closeDb();
    process.exitCode = 1;
  });
