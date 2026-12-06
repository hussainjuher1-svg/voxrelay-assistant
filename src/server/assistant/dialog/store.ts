/**
 * Local booking store (Phase 3, task 5).
 *
 * The Phase 0 audit found NO booking code anywhere in this repository, so
 * bookings live behind a small interface with two implementations:
 *   - JsonBookingStore: append-only JSON file at data/bookings.json (gitignored)
 *   - MemoryBookingStore: in-process (unit tests)
 * Swap-in for a real DB table later: implement BookingStore only.
 *
 * NOTE: this stores booking records (what you asked the assistant to book).
 * It does not create events in any calendar system — nothing here talks to
 * Google Calendar or any external service.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { addMinutes } from "./datetime";

export type Booking = {
  id: string;
  conversationId?: string;
  service: string;
  language: string;
  date: string; // yyyy-mm-dd
  time: string; // HH:MM
  durationMinutes: number | null;
  contact: string;
  name?: string;
  /** Phase 3D: submitted (awaiting assignment) | assigned | cancelled.
   * Legacy JSON files may still say "confirmed" — normalized on load. */
  status: "submitted" | "assigned" | "cancelled";
  idempotencyKey?: string;
  createdAt: string;
  cancelledAt?: string;
  /** Phase 3D (change 5): form extras */
  setting?: string;
  specialty?: string;
  notes?: string;
  timezone?: string;
  urgent?: boolean;
  /** R1: the requested language is offered on request, not booked directly. */
  languageOnRequest?: boolean;
};

export type CreateBookingInput = {
  service: string;
  language: string;
  date: string;
  time: string;
  durationMinutes?: number | null;
  contact: string;
  name?: string;
  conversationId?: string;
  idempotencyKey?: string;
  setting?: string;
  specialty?: string;
  notes?: string;
  timezone?: string;
  urgent?: boolean;
  languageOnRequest?: boolean;
};

export type AvailabilityResult = {
  available: boolean;
  /** alternatives in the same evening/day, HH:MM */
  alternatives: string[];
};

export interface BookingStore {
  create(input: CreateBookingInput): Promise<Booking>;
  get(id: string, contact: string): Promise<Booking | null>;
  cancel(id: string, contact: string): Promise<Booking | null>;
  /** Phase 3D (change 7): patch an existing booking (lookup "change"). */
  update(id: string, patch: Partial<Booking>): Promise<Booking | null>;
  /** Does the slot collide with an existing live booking? */
  checkAvailability(input: {
    date: string;
    time: string;
    language: string;
    service: string;
  }): Promise<AvailabilityResult>;
}

/** Pure collision check shared by both implementations. */
function collides(
  existing: Booking[],
  date: string,
  time: string,
): boolean {
  return existing.some(
    (b) => b.status !== "cancelled" && b.date === date && b.time === time,
  );
}

function alternativesFor(
  existing: Booking[],
  date: string,
  time: string,
): string[] {
  const out: string[] = [];
  for (const offset of [30, 60, -30, 90]) {
    const t = addMinutes(time, offset);
    if (!t) continue;
    if (!collides(existing, date, t)) out.push(t);
    if (out.length === 3) break;
  }
  return out;
}

let counter = 0;
function nextId(): string {
  counter += 1;
  return `BK-${Date.now().toString(36).toUpperCase()}-${counter.toString(36).toUpperCase()}`;
}

export class MemoryBookingStore implements BookingStore {
  private bookings: Booking[] = [];

  async create(input: CreateBookingInput): Promise<Booking> {
    if (input.idempotencyKey) {
      const existing = this.bookings.find(
        (b) => b.idempotencyKey === input.idempotencyKey && b.status !== "cancelled",
      );
      if (existing) return existing;
    }
    const booking: Booking = {
      id: nextId(),
      conversationId: input.conversationId,
      service: input.service,
      language: input.language,
      date: input.date,
      time: input.time,
      durationMinutes: input.durationMinutes ?? null,
      contact: input.contact,
      name: input.name,
      status: "submitted",
      idempotencyKey: input.idempotencyKey,
      createdAt: new Date().toISOString(),
      setting: input.setting,
      specialty: input.specialty,
      notes: input.notes,
      timezone: input.timezone,
      urgent: input.urgent,
    };
    this.bookings.push(booking);
    return booking;
  }

  async get(id: string, contact: string): Promise<Booking | null> {
    const want = id.trim().toLowerCase();
    const norm = (c: string) => c.replace(/\s+/g, "").toLowerCase();
    return (
      this.bookings.find(
        (b) => b.id.toLowerCase() === want && norm(b.contact) === norm(contact),
      ) ?? null
    );
  }

  async cancel(id: string, contact: string): Promise<Booking | null> {
    const b = await this.get(id, contact);
    if (!b || b.status === "cancelled") return null;
    b.status = "cancelled";
    b.cancelledAt = new Date().toISOString();
    return b;
  }

  async update(id: string, patch: Partial<Booking>): Promise<Booking | null> {
    const i = this.bookings.findIndex((b) => b.id === id);
    if (i < 0) return null;
    const merged: Booking = { ...this.bookings[i]!, ...patch, id };
    this.bookings[i] = merged;
    return merged;
  }

  async checkAvailability(input: {
    date: string;
    time: string;
    language: string;
    service: string;
  }): Promise<AvailabilityResult> {
    const hit = collides(this.bookings, input.date, input.time);
    return {
      available: !hit,
      alternatives: hit ? alternativesFor(this.bookings, input.date, input.time) : [],
    };
  }

  /** test helper */
  all(): Booking[] {
    return [...this.bookings];
  }
}

export class JsonBookingStore implements BookingStore {
  private queue: Promise<unknown> = Promise.resolve();
  private memory = new MemoryBookingStore();

  constructor(private readonly file: string) {}

  private async load(): Promise<void> {
    // re-read from disk each op (single-process dev server)
    try {
      const raw = await fs.readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Booking[];
      // Phase 3D: legacy pre-3D files recorded "confirmed" at submit time —
      // those requests were submitted, never assigned.
      for (const b of parsed) {
        if ((b as { status?: string }).status === "confirmed") b.status = "submitted";
      }
      (this.memory as unknown as { bookings: Booking[] }).bookings = parsed;
    } catch {
      /* first run: empty store */
    }
  }

  private async persist(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.memory.all(), null, 2), "utf8");
    await fs.rename(tmp, this.file);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  create(input: CreateBookingInput): Promise<Booking> {
    return this.enqueue(async () => {
      await this.load();
      const b = await this.memory.create(input);
      await this.persist();
      return b;
    });
  }

  get(id: string, contact: string): Promise<Booking | null> {
    return this.enqueue(async () => {
      await this.load();
      return this.memory.get(id, contact);
    });
  }

  cancel(id: string, contact: string): Promise<Booking | null> {
    return this.enqueue(async () => {
      await this.load();
      const b = await this.memory.cancel(id, contact);
      if (b) await this.persist();
      return b;
    });
  }

  update(id: string, patch: Partial<Booking>): Promise<Booking | null> {
    return this.enqueue(async () => {
      await this.load();
      const b = await this.memory.update(id, patch);
      if (b) await this.persist();
      return b;
    });
  }

  checkAvailability(input: {
    date: string;
    time: string;
    language: string;
    service: string;
  }): Promise<AvailabilityResult> {
    return this.enqueue(async () => {
      await this.load();
      return this.memory.checkAvailability(input);
    });
  }
}

/*
 * Phase R1: the shared JSON-file store is gone. Bookings live in Postgres
 * (src/server/assistant/dialog/dbStore.ts) and data/bookings.json no longer
 * exists — scripts/import-bookings.ts moved the last rows across.
 * JsonBookingStore stays exported for tests that need a file-backed store.
 */
