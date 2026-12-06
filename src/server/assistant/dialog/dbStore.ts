/**
 * Phase R1 — bookings live in Postgres, not in data/bookings.json.
 *
 * This class implements the same `BookingStore` interface the dialog machine
 * has always used, so nothing above it changes:
 *
 *   - contact never lands in the clear: contact_encrypted (AES-256-GCM) plus
 *     contact_hash (HMAC) for lookups and contact_masked for lists/logs;
 *   - every write that a human should hear about inserts an `outbox` row in
 *     the SAME transaction as the booking, so a mail server that is down can
 *     never lose the notification (and a rolled-back booking never sends one);
 *   - double confirmation cannot create two rows: `reference`,
 *     `idempotency_key` and a partial unique index on the live slot all
 *     reject the second write.
 *
 * `Booking.id` stays the public reference (BK-…) because that is what users
 * and the dialog machine exchange; the uuid primary key stays internal.
 */
import { and, eq, ne, sql as raw } from "drizzle-orm";
import type { getDb } from "../../../db";
import { bookings, outbox } from "../../../db/schema";
import {
  encryptContact,
  hashContact,
  decryptContact,
  contactCryptoStatus,
} from "../../crypto/contact";
import { addMinutes } from "./datetime";
import type {
  AvailabilityResult,
  Booking,
  BookingStore,
  CreateBookingInput,
} from "./store";
import { maskContact } from "./slots";

type Row = typeof bookings.$inferSelect;

let counter = 0;
function nextReference(): string {
  counter += 1;
  return `BK-${Date.now().toString(36).toUpperCase()}-${counter.toString(36).toUpperCase()}`;
}

function toBooking(row: Row, contact: string): Booking {
  return {
    id: row.reference,
    conversationId: row.conversationId ?? undefined,
    service: row.service,
    language: row.language,
    date: row.date,
    time: row.time,
    durationMinutes: row.durationMinutes ?? null,
    contact,
    name: row.name ?? undefined,
    status: row.status,
    idempotencyKey: row.idempotencyKey ?? undefined,
    createdAt: row.createdAt.toISOString(),
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : undefined,
    setting: row.setting ?? undefined,
    specialty: row.specialty ?? undefined,
    notes: row.notes ?? undefined,
    timezone: row.timezone ?? undefined,
    urgent: row.urgent,
    languageOnRequest: row.languageOnRequest,
  };
}

/** Notification payloads carry the MASKED contact — never the real one. */
/** Postgres unique-violation details survive inside error.cause in drizzle. */
function violationConstraint(err: unknown): string | null {
  let cursor: unknown = err;
  for (let depth = 0; depth < 5 && cursor; depth += 1) {
    const candidate = cursor as { constraint?: string; code?: string; cause?: unknown };
    if (typeof candidate.constraint === "string" && candidate.constraint) {
      return candidate.constraint;
    }
    cursor = candidate.cause;
  }
  return null;
}

function bookingPayload(reference: string, contactMasked: string, extra: Record<string, unknown>) {
  return { reference, contact: contactMasked, ...extra };
}

export class DbBookingStore implements BookingStore {
  /**
   * Lazy on purpose: the rules provider builds default deps for every reply,
   * and a reply that never touches a booking must not need DATABASE_URL
   * (tests and `npm run eval` run without a database).
   */
  constructor(private readonly dbf: () => ReturnType<typeof getDb>) {}

  private get db(): ReturnType<typeof getDb> {
    return this.dbf();
  }

  private async findByReference(reference: string): Promise<Row | null> {
    const rows = await this.db
      .select()
      .from(bookings)
      .where(eq(bookings.reference, reference))
      .limit(1);
    return rows[0] ?? null;
  }

  async create(input: CreateBookingInput): Promise<Booking> {
    const status = contactCryptoStatus();
    if (!status.canWrite) {
      // no key configured in production: refuse rather than store plaintext
      throw new Error("contact_encryption_unavailable");
    }
    const contactEncrypted = encryptContact(input.contact);
    const contactHash = hashContact(input.contact);
    const contactMasked = maskContact(input.contact);

    // Idempotency first: the same confirmation must return the same booking.
    if (input.idempotencyKey) {
      const existing = await this.db
        .select()
        .from(bookings)
        .where(eq(bookings.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (existing[0] && existing[0].status !== "cancelled") {
        return toBooking(existing[0], decryptContact(existing[0].contactEncrypted));
      }
    }

    // Friendly pre-check so a taken slot reads as "slot_taken", not a SQL error.
    // The partial unique index below is what actually makes it impossible.
    const live = await this.db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.date, input.date),
          eq(bookings.time, input.time),
          ne(bookings.status, "cancelled"),
        ),
      )
      .limit(1);
    if (live[0]) throw new Error("slot_taken");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reference = nextReference();
      try {
        return await this.db.transaction(async (tx) => {
          const inserted = await tx
            .insert(bookings)
            .values({
              reference,
              conversationId: input.conversationId ?? null,
              service: input.service,
              language: input.language,
              languageOnRequest: input.languageOnRequest === true,
              date: input.date,
              time: input.time,
              durationMinutes: input.durationMinutes ?? null,
              contactEncrypted,
              contactHash,
              contactMasked,
              name: input.name ?? null,
              setting: input.setting ?? null,
              specialty: input.specialty ?? null,
              notes: input.notes ?? null,
              timezone: input.timezone ?? null,
              urgent: input.urgent === true,
              idempotencyKey: input.idempotencyKey ?? null,
              status: "submitted",
            })
            .returning();
          const row = inserted[0]!;
          await tx.insert(outbox).values({
            kind: "booking.created",
            payload: bookingPayload(row.reference, contactMasked, {
              service: row.service,
              language: row.language,
              date: row.date,
              time: row.time,
              urgent: row.urgent,
              languageOnRequest: row.languageOnRequest,
              bookingId: row.id,
            }),
          });
          return toBooking(row, input.contact);
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // 23505 = unique_violation. Reference collision → retry with a new one;
        // slot or idempotency collision → the caller must see it.
        const constraint = violationConstraint(err);
        if (constraint === "bookings_live_slot_uq" || message.includes("bookings_live_slot_uq")) {
          throw new Error("slot_taken");
        }
        if (
          constraint === "bookings_idempotency_uq" ||
          message.includes("bookings_idempotency_uq")
        ) {
          const existing = await this.db
            .select()
            .from(bookings)
            .where(eq(bookings.idempotencyKey, input.idempotencyKey ?? ""))
            .limit(1);
          if (existing[0]) {
            return toBooking(existing[0], decryptContact(existing[0].contactEncrypted));
          }
        }
        if (
          (constraint === "bookings_reference_uq" ||
            message.includes("bookings_reference_uq")) &&
          attempt < 2
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new Error("booking_reference_collision");
  }

  async get(reference: string, contact: string): Promise<Booking | null> {
    const row = await this.findByReference(reference.trim());
    if (!row) return null;
    if (row.contactHash !== hashContact(contact)) return null;
    return toBooking(row, decryptContact(row.contactEncrypted));
  }

  async cancel(reference: string, contact: string): Promise<Booking | null> {
    const row = await this.findByReference(reference.trim());
    if (!row || row.status === "cancelled") return null;
    if (row.contactHash !== hashContact(contact)) return null;
    return this.db.transaction(async (tx) => {
      const updated = await tx
        .update(bookings)
        .set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
        .where(and(eq(bookings.id, row.id), ne(bookings.status, "cancelled")))
        .returning();
      const after = updated[0];
      if (!after) return null;
      await tx.insert(outbox).values({
        kind: "booking.cancelled",
        payload: bookingPayload(after.reference, after.contactMasked, {
          service: after.service,
          date: after.date,
          time: after.time,
          bookingId: after.id,
        }),
      });
      return toBooking(after, decryptContact(after.contactEncrypted));
    });
  }

  async update(reference: string, patch: Partial<Booking>): Promise<Booking | null> {
    const row = await this.findByReference(reference);
    if (!row) return null;
    const set: Partial<typeof bookings.$inferInsert> = { updatedAt: new Date() };
    if (patch.status) set.status = patch.status;
    if (patch.date) set.date = patch.date;
    if (patch.time) set.time = patch.time;
    if (patch.language) set.language = patch.language;
    if (patch.service) set.service = patch.service;
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.notes !== undefined) set.notes = patch.notes;
    if (patch.setting !== undefined) set.setting = patch.setting;
    if (patch.specialty !== undefined) set.specialty = patch.specialty;
    if (patch.timezone !== undefined) set.timezone = patch.timezone;
    if (patch.urgent !== undefined) set.urgent = patch.urgent;
    if (patch.contact) {
      set.contactEncrypted = encryptContact(patch.contact);
      set.contactHash = hashContact(patch.contact);
      set.contactMasked = maskContact(patch.contact);
    }
    const updated = await this.db
      .update(bookings)
      .set(set)
      .where(eq(bookings.id, row.id))
      .returning();
    const after = updated[0];
    if (!after) return null;
    return toBooking(
      after,
      patch.contact ?? decryptContact(after.contactEncrypted),
    );
  }

  async checkAvailability(input: {
    date: string;
    time: string;
    language: string;
    service: string;
  }): Promise<AvailabilityResult> {
    const live = await this.db
      .select({ time: bookings.time })
      .from(bookings)
      .where(
        and(
          eq(bookings.date, input.date),
          ne(bookings.status, "cancelled"),
        ),
      );
    const taken = new Set(live.map((r) => r.time));
    if (!taken.has(input.time)) return { available: true, alternatives: [] };
    const alternatives: string[] = [];
    for (const offset of [30, 60, -30, 90]) {
      const t = addMinutes(input.time, offset);
      if (!t) continue;
      if (!taken.has(t)) alternatives.push(t);
      if (alternatives.length === 3) break;
    }
    return { available: false, alternatives };
  }

  /** Admin read: masked contacts only, no decryption. */
  async list(options: { status?: string; limit?: number } = {}) {
    const limit = Math.min(options.limit ?? 200, 500);
    const query = this.db.select().from(bookings).limit(limit);
    const rows = options.status
      ? await this.db
          .select()
          .from(bookings)
          .where(raw`${bookings.status}::text = ${options.status}`)
          .orderBy(raw`${bookings.createdAt} desc`)
          .limit(limit)
      : await query.orderBy(raw`${bookings.createdAt} desc`);
    return rows.map((r) => ({
      id: r.id,
      reference: r.reference,
      service: r.service,
      language: r.language,
      date: r.date,
      time: r.time,
      status: r.status,
      contactMasked: r.contactMasked,
      languageOnRequest: r.languageOnRequest,
      urgent: r.urgent,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
