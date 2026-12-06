/**
 * Startup gate.
 *
 * `npm start` and `npm run dev` run this BEFORE the server binds a port.
 *
 *   production  every required setting, the browser allowlist, real encryption
 *               keys, a notification channel and at least one admin account —
 *               any of them missing stops the process with a message that names
 *               the variable and how to produce it
 *   development only warnings, so a laptop with DATABASE_URL still starts
 *
 * Exit code 0 = start, 1 = refuse, with the reason on stderr.
 */
import "dotenv/config";
import { closeDb, getSql } from "../src/db";
import { assertStartupConfigDeep, configProblems } from "../src/server/startup";

// `npm start` runs this from prestart, where npm does NOT set NODE_ENV (Next
// sets it only for its own process). --production makes the gate strict for a
// production start, which is the whole point of the gate.
if (process.argv.includes("--production") && process.env.NODE_ENV !== "production") {
  (process.env as Record<string, string | undefined>).NODE_ENV = "production";
}

async function countAdmins(): Promise<number> {
  const sql = getSql();
  const rows = await sql`select count(*)::int as n from admin_users where password_hash like 'scrypt$%'`;
  return Number(rows[0]?.n ?? 0);
}

async function main() {
  const report = configProblems();
  const production = process.env.NODE_ENV === "production";
  console.log(`Mode: ${production ? "production (strict)" : "development (warnings only)"}`);

  for (const warning of report.warnings) {
    console.warn(`WARN  ${warning.name}: ${warning.message}`);
  }

  if (!report.ok) {
    console.error("");
    console.error(
      `VoxRelay cannot start — ${report.problems.length} required setting(s) are missing or invalid:`,
    );
    for (const problem of report.problems) {
      console.error(`  - ${problem.name}: ${problem.message}`);
    }
    console.error("");
    console.error("See docs/agent-upgrade/secrets.md for every variable and how to generate it.");
    process.exitCode = 1;
    return;
  }

  await assertStartupConfigDeep(countAdmins);
  console.log("Startup configuration OK (required settings present).");
}

main()
  .catch((err) => {
    console.error("");
    console.error(err instanceof Error ? err.message : String(err));
    console.error("");
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => {});
  });
