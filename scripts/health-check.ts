/**
 * `npm run check:health` — ask the running app what it thinks of itself.
 *
 * Reads the same /api/health the monitoring should use, prints a compact
 * summary and exits non-zero when the status is not "ok". Never prints a
 * secret: the endpoint reports capability, not values.
 *
 *   node scripts/health-check.ts [http://127.0.0.1:3000]
 */
const base = (process.argv[2] ?? process.env.HEALTH_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");

type Check = { name: string; state: string; detail: string };
type Health = {
  status: string;
  checks: Check[];
  reasons?: string[];
  notifications?: { channel?: string; status?: string; queue?: Record<string, number | null> };
};

async function main() {
  let body: Health;
  try {
    const res = await fetch(`${base}/api/health`);
    body = (await res.json()) as Health;
  } catch (err) {
    console.error(`cannot reach ${base}/api/health — is the app running? (${(err as Error).message})`);
    process.exitCode = 2;
    return;
  }

  for (const check of body.checks ?? []) {
    console.log(`${check.state.padEnd(4)}  ${check.name.padEnd(14)} ${check.detail}`);
  }
  if (body.notifications) {
    const q = body.notifications.queue ?? {};
    console.log(
      `\nnotifications: ${body.notifications.channel} (${body.notifications.status}) ` +
        `pending=${q.pending} failed=${q.failed} sent=${q.sent}`,
    );
  }
  if (body.status !== "ok") {
    console.error(`\nstatus: ${body.status}${body.reasons?.length ? ` — ${body.reasons.join("; ")}` : ""}`);
    process.exitCode = 1;
    return;
  }
  console.log("\nstatus: ok");
}

void main();
