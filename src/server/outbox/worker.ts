/**
 * Phase R6 — the outbox worker: claim, lease, send, watchdog, rate limit.
 *
 * The booking (or handoff) row and its `outbox` row are written in one
 * transaction, so "the customer booked" and "the team should hear about it"
 * can never disagree. This worker is the only thing that talks to a mail
 * server or webhook:
 *
 *   - claims rows with SELECT … FOR UPDATE SKIP LOCKED
 *   - takes a LEASE on each claimed row (`locked_at`, `locked_by`) and clears it
 *     when the send finishes, so a row that is in flight is visible as such
 *   - sends via webhook and/or SMTP (see src/server/notifications)
 *   - retries with exponential backoff; after OUTBOX_MAX_ATTEMPTS the row is
 *     dead-lettered as `failed` with the last error, and stays visible in the
 *     queue depth
 *   - rate limits per run, per minute and per destination, and defers the rest
 *     by pushing their next_attempt_at forward instead of dropping them
 *   - sweeps leases that outlived their deadline (`releaseStuck`), so a worker
 *     killed mid-send does not strand its rows
 *   - writes a heartbeat every pass (`beat`), so a dead worker is visible
 *     instead of merely quiet
 *   - does NOTHING while no channel is configured, so nothing is silently
 *     dropped and /api/health can show the backlog
 */
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { getDb } from "../../db";
import { outbox, workerHeartbeats } from "../../db/schema";
import type { NotificationKind, SendResult } from "../notifications";
import { notificationStatus, sendNotification } from "../notifications";
import { log } from "../lib/logger";

type Db = ReturnType<typeof getDb>;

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
  /** who is claiming; defaults to OUTBOX_WORKER_ID or host:pid */
  workerId?: string;
  /** rate limits for this pass; defaults to the environment */
  rate?: Partial<RateLimits>;
  /** lease length for a claim, ms */
  leaseMs?: number;
};

export type DrainResult = {
  claimed: number;
  sent: number;
  failed: number;
  retried: number;
  skipped: number;
  /** rows left pending because a rate limit said "not now" */
  deferred: number;
  /** leases released by the watchdog at the start of this pass */
  stuckReleased: number;
  reason?: string;
  channel?: string;
  worker?: string;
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

/* ------------------------------------------------------------------ */
/* identity and lease                                                  */
/* ------------------------------------------------------------------ */

export function workerId(): string {
  const named = (process.env.OUTBOX_WORKER_ID ?? "").trim();
  if (named) return named.slice(0, 100);
  return `${process.env.HOSTNAME ?? "host"}:${process.pid}`.slice(0, 100);
}

/** How long a claim is good for. A send that takes longer than this is a bug. */
export function leaseMs(): number {
  const raw = Number.parseInt(process.env.OUTBOX_LEASE_MS ?? "120000", 10);
  return Number.isFinite(raw) && raw >= 1000 ? raw : 120_000;
}

/* ------------------------------------------------------------------ */
/* rate limits                                                         */
/* ------------------------------------------------------------------ */

export type RateLimits = {
  /** per drain pass */
  perRun: number;
  /** across all workers, per rolling minute */
  perMinute: number;
  /** to one destination, per rolling minute (0 = no per-destination cap) */
  perDestination: number;
};

const LIMIT_CEILING = 10_000;

function readLimit(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? "", 10);
  if (!Number.isFinite(raw) || raw < 0) return fallback;
  return Math.min(raw, LIMIT_CEILING);
}

export function rateLimitsFromEnv(): RateLimits {
  return {
    perRun: readLimit("OUTBOX_RATE_PER_RUN", 50),
    perMinute: readLimit("OUTBOX_RATE_PER_MIN", 60),
    perDestination: readLimit("OUTBOX_RATE_PER_DEST", 10),
  };
}

/**
 * The destination of an outbox row: who the mail is going to, or which webhook.
 * Used only for the per-destination cap, so a bug here can only make the cap
 * less precise — never lose a row.
 */
export function destinationOf(payload: Record<string, unknown>): string {
  const candidates = ["to", "email", "contact", "recipient", "url", "webhook"];
  for (const key of candidates) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim().toLowerCase();
    if (Array.isArray(value) && typeof value[0] === "string") {
      return String(value[0]).trim().toLowerCase();
    }
  }
  const inner = payload["booking"] ?? payload["handoff"];
  if (inner && typeof inner === "object") {
    return destinationOf(inner as Record<string, unknown>);
  }
  return "unknown";
}

const WINDOW_MS = 60_000;

/** How many rows went out in the last minute, in total and per destination. */
async function recentSends(
  db: Db,
  now: Date,
): Promise<{ total: number; byDestination: Map<string, number> }> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const rows = await db
    .select({ payload: outbox.payload })
    .from(outbox)
    .where(and(eq(outbox.status, "sent"), sql`${outbox.sentAt} >= ${since.toISOString()}`))
    .limit(LIMIT_CEILING);
  const byDestination = new Map<string, number>();
  for (const row of rows) {
    const key = destinationOf((row.payload ?? {}) as Record<string, unknown>);
    byDestination.set(key, (byDestination.get(key) ?? 0) + 1);
  }
  return { total: rows.length, byDestination };
}

/* ------------------------------------------------------------------ */
/* watchdog                                                            */
/* ------------------------------------------------------------------ */

export type StuckResult = {
  /** leases released back to `pending` */
  released: number;
  /** leases that had already used their attempts: dead-lettered instead */
  deadLettered: number;
  ids: string[];
};

/**
 * Release rows whose lease outlived its deadline.
 *
 * "Exactly once" matters here: the sweep takes FOR UPDATE SKIP LOCKED and the
 * release is conditional on the same locked_at it saw, so two watchdogs
 * running at the same time cannot both release the same row, and a second
 * sweep in the same breath finds nothing.
 */
export async function releaseStuck(
  db: Db,
  options: { now?: Date; leaseMs?: number; maxAttempts?: number; baseBackoffMs?: number } = {},
): Promise<StuckResult> {
  const now = options.now ?? new Date();
  const lease = options.leaseMs ?? leaseMs();
  const maxAttempts = options.maxAttempts ?? outboxMaxAttempts();
  const deadline = new Date(now.getTime() - lease);
  const result: StuckResult = { released: 0, deadLettered: 0, ids: [] };

  await db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: outbox.id,
        lockedAt: outbox.lockedAt,
        attempts: outbox.attempts,
        lockedBy: outbox.lockedBy,
      })
      .from(outbox)
      .where(
        and(
          eq(outbox.status, "pending"),
          sql`${outbox.lockedAt} is not null`,
          lte(outbox.lockedAt, deadline),
        ),
      )
      .orderBy(asc(outbox.lockedAt))
      .limit(100)
      .for("update", { skipLocked: true });

    for (const row of rows) {
      const exhausted = row.attempts >= maxAttempts;
      await tx
        .update(outbox)
        .set({
          status: exhausted ? "failed" : "pending",
          lockedAt: null,
          lockedBy: null,
          ...(exhausted
            ? { lastError: "stuck: lease expired after the last attempt" }
            : {
                nextAttemptAt: new Date(
                  now.getTime() + backoffMs(row.attempts + 1, options.baseBackoffMs ?? 30_000),
                ),
              }),
        })
        .where(and(eq(outbox.id, row.id), eq(outbox.lockedAt, row.lockedAt!)));
      result.ids.push(row.id);
      if (exhausted) result.deadLettered += 1;
      else result.released += 1;
    }
  });

  if (result.ids.length > 0) {
    /* one event per sweep, not one per row: a dead worker that held 200 rows
     * must not write 200 log lines */
    log("outbox.stuck", {
      released: result.released,
      deadLettered: result.deadLettered,
      leaseMs: lease,
    });
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* heartbeat                                                           */
/* ------------------------------------------------------------------ */

export async function beat(
  db: Db,
  options: {
    worker?: string;
    now?: Date;
    startedAt?: Date;
    drains?: number;
    stuckReleased?: number;
    meta?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const worker = options.worker ?? workerId();
  const now = options.now ?? new Date();
  const startedAt = options.startedAt ?? now;
  await db
    .insert(workerHeartbeats)
    .values({
      worker,
      startedAt,
      beatAt: now,
      drains: options.drains ?? 0,
      stuckReleased: options.stuckReleased ?? 0,
      meta: options.meta ?? {},
    })
    .onConflictDoUpdate({
      target: workerHeartbeats.worker,
      set: {
        beatAt: now,
        drains: options.drains ?? 0,
        stuckReleased: options.stuckReleased ?? 0,
        meta: options.meta ?? {},
      },
    });
}

export type WorkerBeat = {
  worker: string;
  startedAt: Date;
  beatAt: Date;
  ageSeconds: number;
  stale: boolean;
  drains: number;
  stuckReleased: number;
};

/** Every registered worker, with how long ago it last beat. */
export async function workerHealth(
  db: Db,
  options: { now?: Date; staleAfterMs?: number } = {},
): Promise<WorkerBeat[]> {
  const now = options.now ?? new Date();
  const staleAfter = options.staleAfterMs ?? 5 * 60_000;
  const rows = await db.select().from(workerHeartbeats).orderBy(asc(workerHeartbeats.worker));
  return rows.map((row) => {
    const ageSeconds = Math.max(0, Math.round((now.getTime() - row.beatAt.getTime()) / 1000));
    return {
      worker: row.worker,
      startedAt: row.startedAt,
      beatAt: row.beatAt,
      ageSeconds,
      stale: now.getTime() - row.beatAt.getTime() > staleAfter,
      drains: row.drains,
      stuckReleased: row.stuckReleased,
    };
  });
}

/* ------------------------------------------------------------------ */
/* queue depth                                                         */
/* ------------------------------------------------------------------ */

export async function outboxDepth(
  db: Db,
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

/* ------------------------------------------------------------------ */
/* the pass                                                            */
/* ------------------------------------------------------------------ */

export async function drainOutbox(db: Db, options: DrainOptions = {}): Promise<DrainResult> {
  const status = notificationStatus();
  const sender = options.send;
  const worker = options.workerId ?? workerId();
  const result: DrainResult = {
    claimed: 0,
    sent: 0,
    failed: 0,
    retried: 0,
    skipped: 0,
    deferred: 0,
    stuckReleased: 0,
    channel: status.channel,
    worker,
  };

  /* The watchdog runs before the claim on every pass: a row stranded by a dead
   * worker is due work for this one. */
  const stuck = await releaseStuck(db, {
    ...(options.now ? { now: options.now } : {}),
    ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}),
    ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.baseBackoffMs ? { baseBackoffMs: options.baseBackoffMs } : {}),
  });
  result.stuckReleased = stuck.released + stuck.deadLettered;

  if (!status.configured && !sender) {
    result.reason = "notification_channel_not_configured";
    return result;
  }

  const now = options.now ?? new Date();
  /* Compare against the DATABASE clock, not this process's clock: the two can
   * differ by a few milliseconds, and a row written "now" must be claimable. */
  const dueCutoff = options.now ?? sql`now()`;
  const limits: RateLimits = { ...rateLimitsFromEnv(), ...(options.rate ?? {}) };
  const limit = Math.min(options.limit ?? 20, Math.max(limits.perRun, 0));
  const maxAttempts = options.maxAttempts ?? outboxMaxAttempts();
  const lease = options.leaseMs ?? leaseMs();

  if (limit <= 0) {
    result.reason = "rate_limited:per_run";
    log("outbox.rate_limited", { scope: "per_run", limit: limits.perRun, worker });
    return result;
  }

  const window = await recentSends(db, now);
  let budget = Math.max(0, limits.perMinute - window.total);
  if (budget === 0) {
    result.reason = "rate_limited:per_minute";
    log("outbox.rate_limited", { scope: "per_minute", limit: limits.perMinute, worker });
    await deferAll(db, { now, onlyIds: options.onlyIds, limit, extraMs: WINDOW_MS });
    return result;
  }

  const claimed = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.status, "pending"),
          lte(outbox.nextAttemptAt, dueCutoff),
          /* a row under a live lease belongs to another worker */
          or(isNull(outbox.lockedAt), lte(outbox.lockedAt, new Date(now.getTime() - lease))),
          options.onlyIds?.length ? inArray(outbox.id, options.onlyIds) : undefined,
        ),
      )
      .orderBy(asc(outbox.createdAt))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (rows.length === 0) return rows;
    /* take the lease in the same transaction that selected the rows */
    await tx
      .update(outbox)
      .set({ lockedAt: now, lockedBy: worker })
      .where(inArray(outbox.id, rows.map((r) => r.id)));
    return rows.map((r) => ({ ...r, lockedAt: now, lockedBy: worker }));
  });

  result.claimed = claimed.length;

  const perDestination = new Map(window.byDestination);
  for (const row of claimed) {
    if (budget <= 0) {
      /* per-minute cap reached mid-pass: put the rest back, no attempt burned */
      await deferRow(db, row.id, now, WINDOW_MS);
      result.deferred += 1;
      continue;
    }
    const destination = destinationOf((row.payload ?? {}) as Record<string, unknown>);
    const used = perDestination.get(destination) ?? 0;
    if (limits.perDestination > 0 && used >= limits.perDestination) {
      await deferRow(db, row.id, now, WINDOW_MS);
      result.deferred += 1;
      continue;
    }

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
          lockedAt: null,
          lockedBy: null,
        })
        .where(eq(outbox.id, row.id));
      result.sent += 1;
      budget -= 1;
      perDestination.set(destination, used + 1);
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
        lockedAt: null,
        lockedBy: null,
      })
      .where(eq(outbox.id, row.id));
    if (exhausted) {
      result.failed += 1;
      log("outbox.dead_letter", { id: row.id, attempts });
    } else {
      result.retried += 1;
    }
    /* a failed send still spent the destination's chance — do not hammer it */
    budget -= 1;
    perDestination.set(destination, used + 1);
  }

  if (result.deferred > 0) {
    result.reason = "rate_limited:deferred";
    log("outbox.rate_limited", {
      scope: "deferred",
      deferred: result.deferred,
      worker,
      limits,
    });
  }
  return result;
}

async function deferRow(db: Db, id: string, now: Date, extraMs: number): Promise<void> {
  await db
    .update(outbox)
    .set({ nextAttemptAt: new Date(now.getTime() + extraMs), lockedAt: null, lockedBy: null })
    .where(eq(outbox.id, id));
}

async function deferAll(
  db: Db,
  options: { now: Date; onlyIds?: string[]; limit: number; extraMs: number },
): Promise<void> {
  const rows = await db
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.status, "pending"),
        options.onlyIds?.length ? inArray(outbox.id, options.onlyIds) : undefined,
      ),
    )
    .limit(options.limit);
  for (const row of rows) await deferRow(db, row.id, options.now, options.extraMs);
}
