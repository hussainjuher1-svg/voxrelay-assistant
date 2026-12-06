/**
 * Phase R1 — outbox worker CLI.
 *
 *   npm run outbox:send          # one drain pass, prints JSON, exits
 *   npm run outbox:watch         # loop every OUTBOX_INTERVAL_MS (default 15000)
 *
 * Nothing is sent while no channel is configured: the pass reports
 * notification_channel_not_configured and leaves the rows pending.
 */
import "dotenv/config";
import { getDb, closeDb } from "../src/db";
import { drainOutbox, outboxDepth } from "../src/server/outbox/worker";
import { notificationStatus } from "../src/server/notifications";

async function once(): Promise<number> {
  const db = getDb();
  const result = await drainOutbox(db);
  const depth = await outboxDepth(db);
  console.log(
    JSON.stringify(
      { at: new Date().toISOString(), channel: notificationStatus().channel, result, depth },
      null,
      2,
    ),
  );
  return result.failed > 0 ? 1 : 0;
}

async function main() {
  const watch = process.argv.includes("--watch");
  const status = notificationStatus();
  if (!status.configured) {
    console.warn(
      `[outbox] no notification channel configured — missing ${status.missing.join(", ")}`,
    );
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
