/**
 * R6 — outbox watchdog and rate limiting.
 *
 * Three failures this file exists for, none of which the R1 tests could see:
 *
 *  1. a worker killed mid-send left its row claimed forever (the row was
 *     selected FOR UPDATE, which a dead process holds by never committing);
 *  2. a burst of bookings tried to send all of them at once, which is how a
 *     mail relay decides you are a spammer;
 *  3. "failed" and "stuck" were indistinguishable in the log line.
 *
 * Everything runs against the real database; senders are injected.
 */
import "dotenv/config";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { closeDb, getDb, schema } from "../src/db";
import {
  drainOutbox,
  leaseMs,
  releaseStuck,
  beat,
  workerHealth,
  destinationOf,
  rateLimitsFromEnv,
} from "../src/server/outbox/worker";

const hasDb = Boolean(process.env.DATABASE_URL);
const MARK = "r6-outbox-test";
const worker = `test-worker-${process.pid}`;

const ok = async () => ({ ok: true as const, channel: "test" });
const fail = async () => ({ ok: false as const, retryable: true, error: "smtp said no" });

describe("R6 — rate limit configuration", () => {
  it("reads the limits from the environment, with ceilings", () => {
    const env = process.env as Record<string, string | undefined>;
    const saved = { ...env };
    env.OUTBOX_RATE_PER_RUN = "3";
    env.OUTBOX_RATE_PER_MIN = "30";
    env.OUTBOX_RATE_PER_DEST = "2";
    expect(rateLimitsFromEnv()).toEqual({ perRun: 3, perMinute: 30, perDestination: 2 });
    env.OUTBOX_RATE_PER_RUN = "-1";
    env.OUTBOX_RATE_PER_MIN = "not a number";
    expect(rateLimitsFromEnv().perRun).toBe(50);
    expect(rateLimitsFromEnv().perMinute).toBe(60);
    for (const key of ["OUTBOX_RATE_PER_RUN", "OUTBOX_RATE_PER_MIN", "OUTBOX_RATE_PER_DEST"]) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
  });

  it("finds the destination a cap is per", () => {
    expect(destinationOf({ to: "Ops@VoxRelay.example" })).toBe("ops@voxrelay.example");
    expect(destinationOf({ contact: "t•••@example.com" })).toBe("t•••@example.com");
    expect(destinationOf({ booking: { email: "a@b.example" } })).toBe("a@b.example");
    expect(destinationOf({ reference: "BK-1" })).toBe("unknown");
  });
});

describe.skipIf(!hasDb)("R6 — the watchdog", () => {
  const db = getDb();

  async function seed(extra: Partial<typeof schema.outbox.$inferInsert> = {}) {
    const [row] = await db
      .insert(schema.outbox)
      .values({
        kind: "booking.created",
        payload: { marker: MARK, to: `${Math.random().toString(36).slice(2)}@example.com` },
        status: "pending",
        attempts: 0,
        ...extra,
      })
      .returning();
    return row!;
  }

  beforeAll(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
  });

  beforeEach(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
  });

  afterAll(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
  });

  it("a claim is a lease, and a live lease is not claimable", async () => {
    const row = await seed();
    const first = await drainOutbox(db, {
      send: async () => {
        /* while this "send" runs, the row is leased */
        const [during] = await db
          .select()
          .from(schema.outbox)
          .where(eq(schema.outbox.id, row.id));
        expect(during!.lockedAt).not.toBeNull();
        expect(during!.lockedBy).toBeTruthy();
        return { ok: true as const, channel: "test" };
      },
      onlyIds: [row.id],
      workerId: worker,
    });
    expect(first.sent).toBe(1);
    const [after] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, row.id));
    expect(after!.lockedAt, "the lease is cleared when the send finishes").toBeNull();
    expect(after!.lockedBy).toBeNull();
  });

  it("a lease held by a dead worker is not stolen while it is young", async () => {
    const row = await seed({ lockedAt: new Date(), lockedBy: "dead-worker" });
    const out = await drainOutbox(db, { send: ok, onlyIds: [row.id], workerId: worker });
    expect(out.claimed).toBe(0);
    const [after] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, row.id));
    expect(after!.status).toBe("pending");
    expect(after!.lockedBy).toBe("dead-worker");
  });

  it("a stale lease is released exactly once, and the row becomes claimable", async () => {
    const old = new Date(Date.now() - leaseMs() - 60_000);
    const row = await seed({ lockedAt: old, lockedBy: "dead-worker", attempts: 1 });

    const first = await releaseStuck(db, { baseBackoffMs: 1 });
    expect(first.ids).toContain(row.id);
    expect(first.released).toBeGreaterThanOrEqual(1);

    const second = await releaseStuck(db, { baseBackoffMs: 1 });
    expect(second.ids, "the second sweep has nothing left to release").not.toContain(row.id);
    const [after] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, row.id));
    expect(after!.lockedAt).toBeNull();
    expect(after!.lockedBy).toBeNull();
    expect(after!.status).toBe("pending");
    expect(after!.attempts, "being stuck is not an attempt").toBe(1);
  });

  it("a stuck row that already used its attempts is dead-lettered, not looped", async () => {
    const old = new Date(Date.now() - leaseMs() - 60_000);
    const row = await seed({ lockedAt: old, lockedBy: "dead-worker", attempts: 3 });
    const out = await releaseStuck(db, { maxAttempts: 3 });
    expect(out.ids).toContain(row.id);
    expect(out.deadLettered).toBeGreaterThanOrEqual(1);
    const [after] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, row.id));
    expect(after!.status).toBe("failed");
    expect(after!.lastError).toContain("stuck");
  });

  it("the watchdog runs at the top of every drain, and the row comes back", async () => {
    const old = new Date(Date.now() - leaseMs() - 60_000);
    const row = await seed({ lockedAt: old, lockedBy: "dead-worker", nextAttemptAt: new Date() });
    const out = await drainOutbox(db, {
      send: ok,
      onlyIds: [row.id],
      workerId: worker,
      baseBackoffMs: 1,
    });
    expect(out.stuckReleased, "released by the sweep inside the pass").toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    const second = await drainOutbox(db, { send: ok, onlyIds: [row.id], workerId: worker });
    /* released rows go back on the queue after a backoff. A 1ms backoff can put
     * the row back inside the same pass; what matters is that it is sent once. */
    expect(out.sent + second.sent).toBe(1);
    const [after] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, row.id));
    expect(after!.status).toBe("sent");
  });
});

describe.skipIf(!hasDb)("R6 — rate limiting", () => {
  const db = getDb();

  async function seedMany(count: number, to = "shared@example.com") {
    const rows = await db
      .insert(schema.outbox)
      .values(
        Array.from({ length: count }, () => ({
          kind: "booking.created" as const,
          payload: { marker: MARK, to },
          status: "pending" as const,
          attempts: 0,
        })),
      )
      .returning({ id: schema.outbox.id });
    return rows.map((r) => r.id);
  }

  beforeAll(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
  });

  beforeEach(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
  });

  afterAll(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
  });

  it("holds under a burst: per-run cap sends exactly that many, the rest wait", async () => {
    const ids = await seedMany(6);
    const sent: string[] = [];
    const out = await drainOutbox(db, {
      send: async (e) => {
        sent.push(e.id!);
        return ok();
      },
      onlyIds: ids,
      rate: { perRun: 2, perMinute: 1000, perDestination: 0 },
      workerId: worker,
    });
    expect(out.claimed, "the per-run cap limits the claim itself").toBe(2);
    expect(out.sent).toBe(2);
    expect(out.deferred).toBe(0);

    const rows = await db
      .select()
      .from(schema.outbox)
      .where(sql`${schema.outbox.payload}->>'marker' = ${MARK}`);
    const pending = rows.filter((r) => r.status === "pending");
    expect(pending).toHaveLength(4);
    for (const row of pending) {
      expect(row.attempts, "deferral is not a failed attempt").toBe(0);
      expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() - 1000);
      expect(row.lockedAt).toBeNull();
    }
  });

  it("per-destination cap: one busy address does not block the others", async () => {
    const busy = await seedMany(3, "busy@example.com");
    const quiet = await db
      .insert(schema.outbox)
      .values({
        kind: "booking.created",
        payload: { marker: MARK, to: "quiet@example.com" },
        status: "pending",
        attempts: 0,
      })
      .returning({ id: schema.outbox.id });
    const out = await drainOutbox(db, {
      send: ok,
      onlyIds: [...busy, quiet[0]!.id],
      rate: { perRun: 100, perMinute: 1000, perDestination: 1 },
      workerId: worker,
    });
    expect(out.sent).toBe(2); // one busy + the quiet one
    expect(out.deferred).toBe(2);
    const [quietRow] = await db
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.id, quiet[0]!.id));
    expect(quietRow!.status).toBe("sent");
  });

  it("a failed send retries with backoff, then dead-letters at the cap", async () => {
    const [row] = await db
      .insert(schema.outbox)
      .values({
        kind: "booking.created",
        payload: { marker: MARK, to: "retry@example.com" },
        status: "pending",
        attempts: 0,
      })
      .returning();
    const opts = {
      send: fail,
      onlyIds: [row!.id],
      maxAttempts: 2,
      baseBackoffMs: 1,
      rate: { perRun: 10, perMinute: 1000, perDestination: 0 },
      workerId: worker,
    };

    const first = await drainOutbox(db, opts);
    expect(first.retried).toBe(1);
    let [state] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, row!.id));
    expect(state!.status).toBe("pending");
    expect(state!.attempts).toBe(1);
    expect(state!.lastError).toContain("smtp said no");

    await new Promise((r) => setTimeout(r, 10));
    const second = await drainOutbox(db, opts);
    expect(second.failed).toBe(1);
    [state] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, row!.id));
    expect(state!.status).toBe("failed");
    expect(state!.attempts).toBe(2);
    expect(state!.lastError).toContain("smtp said no");

    /* dead letters are not picked up again */
    await new Promise((r) => setTimeout(r, 10));
    const third = await drainOutbox(db, opts);
    expect(third.claimed).toBe(0);
  });
});

describe.skipIf(!hasDb)("R6 — heartbeat", () => {
  const db = getDb();
  const id = `hb-test-${process.pid}`;

  afterAll(async () => {
    await db.delete(schema.workerHeartbeats).where(eq(schema.workerHeartbeats.worker, id));
  });

  it("writes, updates and reads back", async () => {
    const started = new Date(Date.now() - 60_000);
    await beat(db, { worker: id, startedAt: started, drains: 1, stuckReleased: 0 });
    await beat(db, { worker: id, startedAt: started, drains: 2, stuckReleased: 1 });
    const rows = await workerHealth(db);
    const mine = rows.find((r) => r.worker === id)!;
    expect(mine.drains).toBe(2);
    expect(mine.stuckReleased).toBe(1);
    expect(mine.stale).toBe(false);
  });

  it("a worker that stopped beating shows as stale", async () => {
    const old = new Date(Date.now() - 30 * 60_000);
    await beat(db, { worker: `${id}-dead`, now: old, startedAt: old });
    const rows = await workerHealth(db, { staleAfterMs: 60_000 });
    const dead = rows.find((r) => r.worker === `${id}-dead`)!;
    expect(dead.stale).toBe(true);
    expect(dead.ageSeconds).toBeGreaterThan(1500);
    await db.delete(schema.workerHeartbeats).where(eq(schema.workerHeartbeats.worker, `${id}-dead`));
  });
});

/* one close for the whole file: every describe above shares the pool */
afterAll(async () => {
  await closeDb();
});
