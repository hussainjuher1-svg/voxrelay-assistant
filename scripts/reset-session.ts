/**
 * Phase 3C (item 7): dev cleanup — reset a session's dialog state
 * (topicTrail) so counters, tickets and flow start over.
 *
 * Usage:
 *   npm run session:reset -- <conversationId>
 *
 * Requires DATABASE_URL (reads .env from the cwd when present).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { getSql } from "../src/db";

// minimal .env loader — tsx scripts don't get Next's env loading
try {
  const envPath = path.join(process.cwd(), ".env");
  const env = readFileSync(envPath, "utf8");
  for (const line of env.split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]!;
  }
} catch {
  /* no .env — DATABASE_URL must already be in the environment */
}

const conversationId = process.argv[2];
if (!conversationId) {
  console.error("usage: npm run session:reset -- <conversationId>");
  process.exit(1);
}

async function main() {
  const sql = getSql();
  const rows = await sql`select id from conversations where id = ${conversationId}`;
  if (rows.length === 0) {
    console.error(`no conversation found: ${conversationId}`);
    process.exit(1);
  }
  await sql`update conversations set topicTrail = '{}'::jsonb where id = ${conversationId}`;
  console.log(`reset session ${conversationId} (topicTrail cleared)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
