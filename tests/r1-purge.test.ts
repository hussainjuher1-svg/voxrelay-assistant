/**
 * R1 — retention across every table that holds user data (task 6).
 *
 * The purge job is imported directly (scripts/purge-old.ts exports runPurge and
 * purgeCounts) so the test can use its own cutoffs instead of waiting 90 days.
 */
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, schema } from "../src/db";
import { purgeCounts, runPurge } from "../scripts/purge-old";

const hasDb = Boolean(process.env.DATABASE_URL);
if (!hasDb) {
  // eslint-disable-next-line no-console
  console.warn("[R1] DATABASE_URL is not set — purge DB tests are SKIPPED");
}

const OLD = new Date("2020-01-01T00:00:00Z");
const RECENT = new Date();
const IDS = {
  conversationOld: "11111111-1111-4111-8111-111111111111",
  conversationNew: "22222222-2222-4222-8222-222222222222",
  bookingOld: "BK-PURGE-OLD-1",
  bookingNew: "BK-PURGE-NEW-1",
};

describe.skipIf(!hasDb)("R1.6 — one purge job, every table", () => {
  const db = getDb();

  beforeAll(async () => {
    // clean slate for this test's own rows
    await db.execute(sql`delete from outbox where payload->>'marker' = 'r1-purge-test'`);
    await db.execute(sql`delete from bookings where reference in (${IDS.bookingOld}, ${IDS.bookingNew})`);
    await db.execute(sql`delete from conversations where id in (${IDS.conversationOld}::uuid, ${IDS.conversationNew}::uuid)`);

    /* two conversations, one old and one fresh, each with a message, a
     * feedback row, a handoff and an unknown-queue row */
    for (const [id, when] of [
      [IDS.conversationOld, OLD],
      [IDS.conversationNew, RECENT],
    ] as const) {
      await db.insert(schema.conversations).values({
        id,
        sessionId: `purge-test-${id}`,
        locale: null,
        topicTrail: [],
        createdAt: when,
      });
      const [message] = await db
        .insert(schema.messages)
        .values({
          conversationId: id,
          role: "user",
          content: "purge test message",
          mode: "general",
          createdAt: when,
        })
        .returning({ id: schema.messages.id });
      await db.insert(schema.feedback).values({
        messageId: message!.id, // NOT NULL: feedback belongs to a message
        conversationId: id,
        kind: "unknown",
        rating: null,
        userTextRedacted: "purge test",
        createdAt: when,
      });
      await db.insert(schema.handoffs).values({
        conversationId: id,
        reason: "purge_test",
        status: "open",
        createdAt: when,
      });
      await db.insert(schema.unknownQueue).values({
        conversationId: id,
        userTextRedacted: "purge test",
        status: "open",
        createdAt: when,
      });
    }

    for (const [reference, when] of [
      [IDS.bookingOld, OLD],
      [IDS.bookingNew, RECENT],
    ] as const) {
      await db.insert(schema.bookings).values({
        reference,
        service: "phone",
        language: "Bengali",
        date: "2032-01-01",
        time: reference.endsWith("OLD-1") ? "10:00" : "11:00",
        contactEncrypted: "v1:test:test:test",
        contactHash: "purge-test-hash",
        contactMasked: "p•••@example.com",
        createdAt: when,
      });
    }

    await db.insert(schema.outbox).values([
      {
        kind: "booking.created",
        payload: { marker: "r1-purge-test", reference: IDS.bookingOld },
        status: "sent",
        createdAt: OLD,
      },
      {
        kind: "booking.created",
        payload: { marker: "r1-purge-test", reference: IDS.bookingNew },
        status: "pending",
        createdAt: OLD,
      },
    ]);
  });

  afterAll(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = 'r1-purge-test'`);
    await db.execute(sql`delete from bookings where reference in (${IDS.bookingOld}, ${IDS.bookingNew})`);
    await db.execute(sql`delete from conversations where id in (${IDS.conversationOld}::uuid, ${IDS.conversationNew}::uuid)`);
    await closeDb();
  });

  it("the dry run counts every table and deletes nothing", async () => {
    const before = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, IDS.conversationOld));
    const counts = await purgeCounts(db, new Date(Date.now() - 24 * 60 * 60 * 1000), new Date(Date.now() - 24 * 60 * 60 * 1000));
    expect(counts.conversations).toBeGreaterThanOrEqual(1);
    expect(counts.messages).toBeGreaterThanOrEqual(1);
    expect(counts.feedback).toBeGreaterThanOrEqual(1);
    expect(counts.handoffs).toBeGreaterThanOrEqual(1);
    expect(counts.unknownQueue).toBeGreaterThanOrEqual(1);
    expect(counts.bookings).toBeGreaterThanOrEqual(1);
    expect(counts.outbox).toBeGreaterThanOrEqual(1);
    const after = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, IDS.conversationOld));
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("deletes old rows in every table and keeps the fresh ones", async () => {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await runPurge(db, cutoff, cutoff);

    const oldConversation = await db
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, IDS.conversationOld));
    expect(oldConversation).toHaveLength(0);

    const newConversation = await db
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, IDS.conversationNew));
    expect(newConversation).toHaveLength(1);

    // cascade: the old conversation took its children with it
    const children: Array<[string, string]> = [
      ["messages", "messages"],
      ["feedback", "feedback"],
      ["handoffs", "handoffs"],
      ["unknown_queue", "unknown_queue"],
    ];
    for (const [label, table] of children) {
      const rows = await db.execute(
        sql.raw(
          `select count(*)::int as n from ${table} where conversation_id = '${IDS.conversationOld}'`,
        ),
      );
      const count = (rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
      expect({ table: label, count }).toEqual({ table: label, count: 0 });
    }

    const bookings = await db
      .select({ reference: schema.bookings.reference })
      .from(schema.bookings)
      .where(sql`reference in (${IDS.bookingOld}, ${IDS.bookingNew})`);
    expect(bookings.map((b) => b.reference)).toEqual([IDS.bookingNew]);

    // only the SENT outbox row was old enough to delete
    const outbox = await db
      .select({ status: schema.outbox.status, ref: sql<string>`payload->>'reference'` })
      .from(schema.outbox)
      .where(sql`payload->>'marker' = 'r1-purge-test'`);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.status).toBe("pending");
  });
});
