/**
 * Phase R1 — the outbox worker.
 *
 * The booking (or handoff) row and its `outbox` row are written in one
 * transaction, so "the customer booked" and "the team should hear about it"
 * can never disagree. This worker is the only thing that talks to a mail
 * server or webhook:
 *
 *   - claims rows with SELECT … FOR UPDATE SKIP LOCKED (several workers are safe)
 *   - sends via webhook and/or SMTP (see src/server/notifications)
 *   - retries with exponential backoff; after OUTBOX_MAX_ATTEMPTS the row is
 *     marked `failed` with the last error, and stays visible in the queue depth
 *   - does NOTHING while no channel is configured, so nothing is silently
 *     dropped and /api/health can show the backlog
 */
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { getDb } from "../../db";
import { outbox } from "../../db/schema";
import type { NotificationKind, SendResult } from "../notifications";
import { notificationStatus, sendNotification } from "../notifications";

export type DrainOptions = {
  limit?: number;
  now?: Date;
  maxAttempts?: number;
  /** test hook: replaces the real sender */
  send?: (event: {
    id?: string;
    kind: NotificationKind;
    payload: Record<string, unknown>;
  }) => Promise<SendResult>;
  /** test hook: short backoff instead of minutes */
  baseBackoffMs?: number;
  /** only these rows (used by --id and by tests that must not touch the rest) */
  onlyIds?: string[];
};

export type DrainResult = {
  claimed: number;
  sent: number;
  failed: number;
  retried: number;
  skipped: number;
  reason?: string;
  channel?: string;
};

export function outboxMaxAttempts(): number {
  const raw = Number.parseInt(process.env.OUTBOX_MAX_ATTEMPTS ?? "5", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 5;
}

/** 30s, 60s, 120s, 240s … capped at one hour. */
export function backoffMs(attempts: number, base = 30_000): number {
  const exp = Math.min(attempts - 1, 7);
  return Math.min(base * 2 ** Math.max(exp, 0), 60 * 60 * 1000);
}

export async function outboxDepth(
  db: ReturnType<typeof getDb>,
): Promise<{ pending: number; failed: number; sent: number; oldestPendingAgeSeconds: number | null }> {
  const rows = await db
    .select({
      status: outbox.status,
      count: sql<number>`count(*)::int`,
      oldest: sql<string | null>`min(${outbox.createdAt})`,
    })
    .from(outbox)
    .groupBy(outbox.status);
  const by = new Map(rows.map((r) => [r.status, r]));
  const oldest = by.get("pending")?.oldest ?? null;
  return {
    pending: by.get("pending")?.count ?? 0,
    failed: by.get("failed")?.count ?? 0,
    sent: by.get("sent")?.count ?? 0,
    oldestPendingAgeSeconds: oldest
      ? Math.max(0, Math.round((Date.now() - new Date(oldest).getTime()) / 1000))
      : null,
  };
}

export async function drainOutbox(
  db: ReturnType<typeof getDb>,
  options: DrainOptions = {},
): Promise<DrainResult> {
  const status = notificationStatus();
  const sender = options.send;
  if (!status.configured && !sender) {
    return {
      claimed: 0,
      sent: 0,
      failed: 0,
      retried: 0,
      skipped: 0,
      reason: "notification_channel_not_configured",
    };
  }

  const now = options.now ?? new Date();
  /* Compare against the DATABASE clock, not this process's clock: the two can
   * differ by a few milliseconds, and a row written "now" must be claimable. */
  const dueCutoff = options.now ?? sql`now()`;
  const limit = options.limit ?? 20;
  const maxAttempts = options.maxAttempts ?? outboxMaxAttempts();
  const result: DrainResult = {
    claimed: 0,
    sent: 0,
    failed: 0,
    retried: 0,
    skipped: 0,
    channel: status.channel,
  };

  const claimed = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.status, "pending"),
          lte(outbox.nextAttemptAt, dueCutoff),
          options.onlyIds?.length ? inArray(outbox.id, options.onlyIds) : undefined,
        ),
      )
      .orderBy(asc(outbox.createdAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    return rows;
  });

  result.claimed = claimed.length;

  for (const row of claimed) {
    const send = sender ?? sendNotification;
    const outcome = await send({
      id: row.id,
      kind: row.kind as NotificationKind,
      payload: row.payload as Record<string, unknown>,
    });
    const attempts = row.attempts + 1;

    if (outcome.ok) {
      await db
        .update(outbox)
        .set({
          status: "sent",
          attempts,
          sentAt: new Date(),
          channel: outcome.channel,
          lastError: null,
        })
        .where(eq(outbox.id, row.id));
      result.sent += 1;
      continue;
    }

    const exhausted = attempts >= maxAttempts || outcome.retryable === false;
    await db
      .update(outbox)
      .set({
        status: exhausted ? "failed" : "pending",
        attempts,
        lastError: outcome.error.slice(0, 500),
        nextAttemptAt: new Date(
          now.getTime() + backoffMs(attempts, options.baseBackoffMs ?? 30_000),
        ),
      })
      .where(eq(outbox.id, row.id));
    if (exhausted) result.failed += 1;
    else result.retried += 1;
  }

  return result;
}
