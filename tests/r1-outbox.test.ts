/**
 * R1 — outbox retry and give-up (task 3), and the notification transport.
 *
 * The sender is injected, so the retry logic is tested deterministically:
 * failure → attempts+1 and a future nextAttemptAt; success → sent; too many
 * failures → failed with the last error kept.
 */
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, schema } from "../src/db";
import { backoffMs, drainOutbox, outboxDepth } from "../src/server/outbox/worker";
import { notificationStatus } from "../src/server/notifications";

const hasDb = Boolean(process.env.DATABASE_URL);
if (!hasDb) {
  // eslint-disable-next-line no-console
  console.warn("[R1] DATABASE_URL is not set — outbox DB tests are SKIPPED");
}

const MARK = "r1-outbox-test";

describe("R1.3 — backoff schedule", () => {
  it("doubles from 30s and caps at one hour", () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(9)).toBe(60 * 60 * 1000);
  });
});

describe("R1.3 — notification channel status", () => {
  const env = process.env as Record<string, string | undefined>;
  it("says NOT CONFIGURED when nothing is set", () => {
    const saved = { url: env.NOTIFY_WEBHOOK_URL, host: env.SMTP_HOST };
    delete env.NOTIFY_WEBHOOK_URL;
    delete env.SMTP_HOST;
    const status = notificationStatus();
    expect(status.configured).toBe(false);
    expect(status.channel).toBe("none");
    expect(status.missing).toContain("NOTIFY_WEBHOOK_URL");
    if (saved.url) env.NOTIFY_WEBHOOK_URL = saved.url;
    if (saved.host) env.SMTP_HOST = saved.host;
  });

  it("reports webhook when NOTIFY_WEBHOOK_URL is set", () => {
    const saved = env.NOTIFY_WEBHOOK_URL;
    env.NOTIFY_WEBHOOK_URL = "http://127.0.0.1:9/hook";
    const status = notificationStatus();
    expect(status.configured).toBe(true);
    expect(status.channel).toMatch(/webhook/);
    if (saved === undefined) delete env.NOTIFY_WEBHOOK_URL;
    else env.NOTIFY_WEBHOOK_URL = saved;
  });
});

describe.skipIf(!hasDb)("R1.3 — outbox worker", () => {
  const db = getDb();

  beforeAll(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
  });

  afterAll(async () => {
    await db.execute(sql`delete from outbox where payload->>'marker' = ${MARK}`);
    await closeDb();
  });

  async function seed(): Promise<string> {
    const rows = await db
      .insert(schema.outbox)
      .values({
        kind: "booking.created",
        payload: { marker: MARK, reference: "BK-TEST-1", contact: "t•••@example.com" },
        status: "pending",
        // written in the past so the claim never races the database clock
        nextAttemptAt: new Date(Date.now() - 5_000),
      })
      .returning({ id: schema.outbox.id });
    return rows[0]!.id;
  }

  it("keeps a row pending with a future retry time when the send fails", async () => {
    const id = await seed();
    const result = await drainOutbox(db, {
      limit: 50,
      maxAttempts: 3,
      baseBackoffMs: 5_000,
      onlyIds: [id],
      send: async () => ({ ok: false, error: "smtp_error:connection refused", retryable: true }),
    });
    expect(result.claimed).toBeGreaterThanOrEqual(1);
    expect(result.retried).toBeGreaterThanOrEqual(1);

    const [row] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, id));
    expect(row!.status).toBe("pending");
    expect(row!.attempts).toBe(1);
    expect(row!.lastError).toContain("connection refused");
    expect(row!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("does not retry a row before nextAttemptAt", async () => {
    const id = await seed();
    await db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date(Date.now() + 60_000) })
      .where(eq(schema.outbox.id, id));
    let called = 0;
    const result = await drainOutbox(db, {
      limit: 50,
      onlyIds: [id],
      send: async () => {
        called += 1;
        return { ok: true, channel: "webhook" };
      },
    });
    expect(result.claimed).toBe(0);
    expect(called).toBe(0);
  });

  it("marks the row sent after a successful retry", async () => {
    const id = await seed();
    const result = await drainOutbox(db, {
      limit: 50,
      onlyIds: [id],
      send: async () => ({ ok: true, channel: "webhook" }),
    });
    expect(result.sent).toBeGreaterThanOrEqual(1);
    const [row] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, id));
    expect(row!.status).toBe("sent");
    expect(row!.sentAt).toBeTruthy();
    expect(row!.channel).toBe("webhook");
  });

  it("gives up after maxAttempts and keeps the error", async () => {
    const id = await seed();
    await drainOutbox(db, {
      limit: 50,
      maxAttempts: 2,
      baseBackoffMs: 1,
      onlyIds: [id],
      send: async () => ({ ok: false, error: "webhook_http_500", retryable: true }),
    });
    await db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(schema.outbox.id, id));
    const second = await drainOutbox(db, {
      limit: 50,
      maxAttempts: 2,
      baseBackoffMs: 1,
      onlyIds: [id],
      send: async () => ({ ok: false, error: "webhook_http_500", retryable: true }),
    });
    expect(second.failed).toBeGreaterThanOrEqual(1);
    const [row] = await db.select().from(schema.outbox).where(eq(schema.outbox.id, id));
    expect(row!.status).toBe("failed");
    expect(row!.attempts).toBe(2);
    expect(row!.lastError).toBe("webhook_http_500");
  });

  it("does nothing at all when no channel is configured", async () => {
    /* The state is forced, not inherited: a developer's .env may well have a
     * working webhook (the R1 live proof does), and this test is about the
     * no-channel path. */
    const env = process.env as Record<string, string | undefined>;
    const saved = { webhook: env.NOTIFY_WEBHOOK_URL, smtp: env.SMTP_HOST };
    delete env.NOTIFY_WEBHOOK_URL;
    delete env.SMTP_HOST;
    try {
      const result = await drainOutbox(db, { limit: 50 });
      expect(result.claimed).toBe(0);
      expect(result.reason).toBe("notification_channel_not_configured");
    } finally {
      if (saved.webhook !== undefined) env.NOTIFY_WEBHOOK_URL = saved.webhook;
      if (saved.smtp !== undefined) env.SMTP_HOST = saved.smtp;
    }
  });

  it("reports queue depth by status", async () => {
    await seed();
    const depth = await outboxDepth(db);
    expect(depth.pending).toBeGreaterThanOrEqual(1);
    expect(depth.failed).toBeGreaterThanOrEqual(0);
    expect(depth.sent).toBeGreaterThanOrEqual(0);
  });
});
