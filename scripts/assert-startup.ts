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
import { getKnowledgeOrThrow } from "../src/server/assistant/knowledge/loader";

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

  /* THE KNOWLEDGE BASE HAS TO BE READABLE BEFORE THE FIRST QUESTION, NOT DURING IT.
   *
   * This parser used to run only when a knowledge question arrived, so a checkout
   * it could not read (CRLF line endings, a bad front matter, a missing file)
   * produced a server that started cleanly, answered "hi", and then threw from
   * inside `/api/chat` on the first real question. Parsing it here turns that
   * into a start-up failure that names the file and the reason — the same shape
   * as every other required-setting check — while the runtime itself degrades to
   * an honest "I don't know" (see getKnowledge in knowledge/loader.ts).
   *
   * Production stays strict; development only warns, like the settings above,
   * because a laptop mid-edit should still be able to run the app. */
  try {
    const kb = getKnowledgeOrThrow();
    console.log(
      `Knowledge index OK (${kb.entries.length} servable entries, ${kb.files.length} files).`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (production) {
      console.error("");
      console.error(`VoxRelay cannot start — the knowledge base is unreadable:`);
      console.error(`  - ${message}`);
      console.error("");
      console.error(
        "Knowledge files must open with a '---' front-matter block and use '## ' for entries. " +
          "On Windows this is usually CRLF line endings; the parser handles those, so check the file itself.",
      );
      process.exitCode = 1;
      return;
    }
    console.warn(`WARN  knowledge: unreadable in development — ${message}`);
  }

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
