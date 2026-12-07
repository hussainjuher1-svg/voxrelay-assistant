/**
 * Phase R1/R6 — outbox worker CLI.
 *
 *   npm run outbox:send          # one pass (watchdog + drain), prints JSON, exits
 *   npm run outbox:watch         # loop every OUTBOX_INTERVAL_MS (default 15000)
 *   npm run outbox:send -- --heartbeat   # only write the heartbeat and report
 *
 * Every pass: release leases that outlived their deadline, drain within the
 * rate limits, write a heartbeat, and report the queue depth plus any worker
 * whose heartbeat has gone stale.
 *
 * Nothing is sent while no channel is configured: the pass reports
 * notification_channel_not_configured and leaves the rows pending.
 */
import "dotenv/config";
import { getDb, closeDb } from "../src/db";
import {
  beat,
  drainOutbox,
  leaseMs,
  outboxDepth,
  rateLimitsFromEnv,
  workerHealth,
  workerId,
} from "../src/server/outbox/worker";
import { notificationStatus } from "../src/server/notifications";

const STARTED_AT = new Date();
let drains = 0;
let stuckReleased = 0;

async function once(): Promise<number> {
  const db = getDb();
  const worker = workerId();
  const result = await drainOutbox(db);
  drains += 1;
  stuckReleased += result.stuckReleased;
  await beat(db, {
    worker,
    startedAt: STARTED_AT,
    drains,
    stuckReleased,
    meta: { channel: notificationStatus().channel, lastResult: result },
  });
  const depth = await outboxDepth(db);
  const workers = await workerHealth(db);
  const stale = workers.filter((w) => w.stale && w.worker !== worker);
  console.log(
    JSON.stringify(
      {
        at: new Date().toISOString(),
        worker,
        channel: notificationStatus().channel,
        leaseMs: leaseMs(),
        limits: rateLimitsFromEnv(),
        result,
        depth,
        workers,
        staleWorkers: stale.map((w) => w.worker),
      },
      null,
      2,
    ),
  );
  if (stale.length > 0) {
    console.warn(
      `[outbox] ${stale.length} worker(s) stopped beating: ${stale.map((w) => w.worker).join(", ")}`,
    );
  }
  return result.failed > 0 ? 1 : 0;
}

async function main() {
  const watch = process.argv.includes("--watch");
  const heartbeatOnly = process.argv.includes("--heartbeat");
  const status = notificationStatus();
  if (!status.configured) {
    console.warn(
      `[outbox] no notification channel configured — missing ${status.missing.join(", ")}`,
    );
  }

  if (heartbeatOnly) {
    await beat(getDb(), { worker: workerId(), startedAt: STARTED_AT });
    const workers = await workerHealth(getDb());
    console.log(JSON.stringify({ workers }, null, 2));
    return;
  }

  if (!watch) {
    process.exitCode = await once();
    return;
  }

  const interval = Number.parseInt(process.env.OUTBOX_INTERVAL_MS ?? "15000", 10);
  const every = Number.isFinite(interval) && interval > 1000 ? interval : 15000;
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    try {
      await once();
    } catch (err) {
      console.error("[outbox] drain failed:", err instanceof Error ? err.message : err);
    }
    if (stopping) break;
    await new Promise((r) => setTimeout(r, every));
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
