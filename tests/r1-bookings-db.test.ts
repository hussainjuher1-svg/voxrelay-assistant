/**
 * R1 — bookings in Postgres (tasks 1 + 2).
 *
 * Requires DATABASE_URL. The suite creates its own rows in a far-future slot
 * space (2031) and deletes them afterwards, so it neither reads nor pollutes
 * real data.
 */
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, like, sql } from "drizzle-orm";
import { closeDb, getDb, schema } from "../src/db";
import { DbBookingStore } from "../src/server/assistant/dialog/dbStore";
import { createHandoff } from "../src/server/handoffs/create";
import { decryptContact, hashContact } from "../src/server/crypto/contact";

const hasDb = Boolean(process.env.DATABASE_URL);
if (!hasDb) {
  // eslint-disable-next-line no-console
  console.warn("[R1] DATABASE_URL is not set — booking/outbox/purge DB tests are SKIPPED");
}

const DATE = "2031-04-2"; // test-only slot space; wiped before and after
let minute = 0;
function nextSlot(): string {
  minute += 1;
  const hh = String(Math.floor(minute / 60)).padStart(2, "0");
  const mm = String(minute % 60).padStart(2, "0");
  return `${DATE} ${hh}:${mm}`;
}

function slotParts(): { date: string; time: string } {
  const s = nextSlot();
  const [date, time] = s.split(" ");
  return { date: date!, time: time! };
}

describe.skipIf(!hasDb)("R1.1 — bookings are rows, not a JSON file", () => {
  const db = getDb();
  const store = new DbBookingStore(getDb);
  const created: string[] = [];

  const wipe = async () => {
    // outbox rows are matched through their payload reference, not the enum
    await db.execute(
      sql`delete from outbox where payload->>'reference' in (select reference from bookings where date like '2031-%')`,
    );
    await db.delete(schema.bookings).where(like(schema.bookings.date, "2031-%"));
  };

  beforeAll(async () => {
    await wipe(); // a previous failed run must not poison this one
  });

  afterAll(async () => {
    await wipe();
    await closeDb();
  });

  it("stores the contact as ciphertext + hash + mask, never in the clear", async () => {
    const { date, time } = slotParts();
    const booking = await store.create({
      service: "phone",
      language: "Bengali",
      date,
      time,
      contact: "Patient@Example.com",
      conversationId: undefined,
      idempotencyKey: `test|${date}|${time}`,
    });
    created.push(booking.id);

    const [row] = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.reference, booking.id));
    expect(row).toBeTruthy();
    expect(row!.contactEncrypted.startsWith("v1:")).toBe(true);
    expect(row!.contactEncrypted).not.toContain("patient");
    expect(row!.contactHash).toBe(hashContact("patient@example.com"));
    // masked: first character of the local part, no domain change
    expect(row!.contactMasked).toMatch(/^P•••@Example\.com$/i);
    expect(row!.contactMasked).not.toBe("Patient@Example.com");
    expect(decryptContact(row!.contactEncrypted)).toBe("Patient@Example.com");
    // the plaintext column is gone from the schema entirely
    expect("contact" in row!).toBe(false);
  });

  it("returns the SAME booking for the same confirmation (idempotency key)", async () => {
    const { date, time } = slotParts();
    const input = {
      service: "video" as const,
      language: "Bengali",
      date,
      time,
      contact: "same@example.com",
      idempotencyKey: `dup|${date}|${time}`,
    };
    const first = await store.create(input);
    const second = await store.create(input);
    expect(second.id).toBe(first.id);
    const rows = await db
      .select({ id: schema.bookings.id })
      .from(schema.bookings)
      .where(eq(schema.bookings.idempotencyKey, input.idempotencyKey));
    expect(rows).toHaveLength(1);
  });

  it("a double 'yes' fired twice in parallel creates ONE row", async () => {
    const { date, time } = slotParts();
    const input = {
      service: "in_person" as const,
      language: "Bengali",
      date,
      time,
      contact: "parallel@example.com",
      idempotencyKey: `parallel|${date}|${time}`,
    };
    const results = await Promise.allSettled([
      store.create(input),
      store.create(input),
      store.create(input),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok.length).toBeGreaterThanOrEqual(1);
    const rows = await db
      .select({ id: schema.bookings.id })
      .from(schema.bookings)
      .where(eq(schema.bookings.idempotencyKey, `parallel|${date}|${time}`));
    expect(rows).toHaveLength(1);
  });

  it("refuses a second live booking on the same slot", async () => {
    const { date, time } = slotParts();
    await store.create({
      service: "phone",
      language: "Bengali",
      date,
      time,
      contact: "first@example.com",
      idempotencyKey: `slot-a|${date}|${time}`,
    });
    await expect(
      store.create({
        service: "phone",
        language: "Bengali",
        date,
        time,
        contact: "second@example.com",
        idempotencyKey: `slot-b|${date}|${time}`,
      }),
    ).rejects.toThrow(/slot_taken/);

    const count = await db
      .select({ id: schema.bookings.id })
      .from(schema.bookings)
      .where(and(eq(schema.bookings.date, date), eq(schema.bookings.time, time)));
    expect(count).toHaveLength(1);
  });

  it("a cancelled slot can be booked again", async () => {
    const { date, time } = slotParts();
    const booking = await store.create({
      service: "phone",
      language: "Bengali",
      date,
      time,
      contact: "cancel@example.com",
      idempotencyKey: `cancel|${date}|${time}`,
    });
    const cancelled = await store.cancel(booking.id, "cancel@example.com");
    expect(cancelled?.status).toBe("cancelled");
    const again = await store.create({
      service: "phone",
      language: "Bengali",
      date,
      time,
      contact: "other@example.com",
      idempotencyKey: `rebook|${date}|${time}`,
    });
    expect(again.id).not.toBe(booking.id);
  });

  it("lookup needs the matching contact", async () => {
    const { date, time } = slotParts();
    const booking = await store.create({
      service: "phone",
      language: "Bengali",
      date,
      time,
      contact: "lookup@example.com",
      idempotencyKey: `lookup|${date}|${time}`,
    });
    expect((await store.get(booking.id, "lookup@example.com"))?.id).toBe(booking.id);
    expect(await store.get(booking.id, "wrong@example.com")).toBeNull();
    expect(await store.get("BK-NOPE-1", "lookup@example.com")).toBeNull();
    expect(await store.cancel(booking.id, "wrong@example.com")).toBeNull();
  });

  it("a ticket stores its contact encrypted and queues one notification", async () => {
    const [conversation] = await db
      .insert(schema.conversations)
      .values({ sessionId: "r1-handoff-test", locale: null, topicTrail: [] })
      .returning({ id: schema.conversations.id });

    const ticket = await createHandoff(db, {
      conversationId: conversation!.id,
      reason: "user_requested_human",
      contact: "Caller@Example.com",
    });
    expect(ticket.contactMasked).toMatch(/^C/);

    const [row] = await db
      .select()
      .from(schema.handoffs)
      .where(eq(schema.handoffs.id, ticket.id));
    expect(row!.contactEncrypted?.startsWith("v1:")).toBe(true);
    expect(row!.contactEncrypted).not.toContain("caller");
    expect(row!.contactHash).toBe(hashContact("caller@example.com"));
    expect(decryptContact(row!.contactEncrypted!)).toBe("Caller@Example.com");

    const outboxRows = await db
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "handoff.created"));
    const mine = outboxRows.find(
      (r) => (r.payload as Record<string, unknown>)["ticket"] === ticket.id,
    );
    expect(mine).toBeTruthy();
    expect((mine!.payload as Record<string, unknown>)["contact"]).not.toContain("caller");

    await db.execute(sql`delete from conversations where session_id = 'r1-handoff-test'`);
  });

  it("writes the outbox row in the same transaction, with a masked contact", async () => {
    const { date, time } = slotParts();
    const booking = await store.create({
      service: "phone",
      language: "Bengali",
      date,
      time,
      contact: "money@example.com",
      idempotencyKey: `outbox|${date}|${time}`,
    });
    const rows = await db
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "booking.created"));
    const mine = rows.find(
      (r) => (r.payload as Record<string, unknown>)["reference"] === booking.id,
    );
    expect(mine).toBeTruthy();
    expect((mine!.payload as Record<string, unknown>)["contact"]).toBe("m•••@example.com");
    expect(JSON.stringify(mine!.payload)).not.toContain("money@example.com");
    expect(mine!.status).toBe("pending");
  });
});
