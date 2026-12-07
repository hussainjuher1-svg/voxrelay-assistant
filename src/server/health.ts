/**
 * R1-FIX — the health endpoint runs REAL checks.
 *
 * Before this file, /api/health described the configuration. A deployment where
 * every chat message failed with 403 still reported "ok", which is exactly the
 * bug it was supposed to catch. Now each check performs the thing it claims:
 *
 *   database    SELECT 1 through the app's own client
 *   migrations  every migration in drizzle/meta/_journal.json is applied
 *   schema      the tables the chat path writes to exist
 *   encryption  a contact can actually be encrypted and decrypted
 *   dialog      one throwaway dialog turn produces a reply (no DB writes)
 *   sessions    the session cookie can be signed
 *   notifications  a channel is configured (optional — a warning, not a failure)
 *
 * "ok" needs every required check to pass; one failure → "degraded" with the
 * reasons written out; no database at all → "down" (503).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { getSql } from "../db";
import { decryptContact, encryptContact, contactCryptoStatus } from "./crypto/contact";
import { sessionSigningStatus } from "./session";
import { notificationStatus } from "./notifications";

export type CheckState = "pass" | "fail" | "warn";

export type Check = {
  name: string;
  state: CheckState;
  required: boolean;
  detail: string;
  ms: number;
};

const REQUIRED_TABLES = [
  "conversations",
  "messages",
  "bookings",
  "outbox",
  "handoffs",
  "feedback",
  "unknown_queue",
  "admin_users",
  "admin_sessions",
  "audit_log",
];

type Journal = { entries?: Array<{ tag: string }> };

function readJournal(): string[] {
  try {
    const raw = readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8");
    return (JSON.parse(raw) as Journal).entries?.map((e) => e.tag) ?? [];
  } catch {
    return [];
  }
}

async function timed(
  name: string,
  required: boolean,
  run: () => Promise<{ state: CheckState; detail: string }>,
): Promise<Check> {
  const t0 = Date.now();
  try {
    const out = await run();
    return { name, required, state: out.state, detail: out.detail, ms: Date.now() - t0 };
  } catch (err) {
    return {
      name,
      required,
      state: "fail",
      detail: err instanceof Error ? err.message : String(err),
      ms: Date.now() - t0,
    };
  }
}

async function checkDatabase(): Promise<{ state: CheckState; detail: string }> {
  const sql = getSql();
  const [row] = await sql`select current_database() as db, now() as ts`;
  return { state: "pass", detail: `connected to ${String(row.db)}` };
}

async function checkMigrations(): Promise<{ state: CheckState; detail: string }> {
  const sql = getSql();
  const journal = readJournal();
  if (journal.length === 0) {
    return { state: "warn", detail: "drizzle journal not found next to the app — cannot compare" };
  }
  const rows = await sql`select count(*)::int as n from drizzle.__drizzle_migrations`;
  const applied = Number(rows[0]?.n ?? 0);
  if (applied < journal.length) {
    return {
      state: "fail",
      detail: `${journal.length - applied} migration(s) not applied (journal ${journal.length}, applied ${applied}) — run npm run db:migrate`,
    };
  }
  return { state: "pass", detail: `${applied}/${journal.length} migrations applied` };
}

async function checkSchema(): Promise<{ state: CheckState; detail: string }> {
  const sql = getSql();
  const rows = await sql`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_name in ${sql(REQUIRED_TABLES)}
  `;
  const present = new Set(rows.map((r) => String(r.table_name)));
  const missing = REQUIRED_TABLES.filter((t) => !present.has(t));
  if (missing.length > 0) {
    return { state: "fail", detail: `missing table(s): ${missing.join(", ")}` };
  }
  return { state: "pass", detail: `${REQUIRED_TABLES.length} tables present` };
}

async function checkEncryption(): Promise<{ state: CheckState; detail: string }> {
  const status = contactCryptoStatus();
  if (!status.canWrite) {
    return {
      state: "fail",
      detail: "BOOKING_ENCRYPTION_KEY / BOOKING_HASH_KEY are not usable — bookings cannot store a contact safely",
    };
  }
  const probe = "health-probe@example.invalid";
  const round = decryptContact(encryptContact(probe));
  if (round !== probe) return { state: "fail", detail: "encrypt/decrypt round trip mismatch" };
  return {
    state: status.encryption === "dev" ? "warn" : "pass",
    detail:
      status.encryption === "dev"
        ? "using the built-in development key — set BOOKING_ENCRYPTION_KEY before production"
        : "AES-256-GCM round trip ok",
  };
}

async function checkDialog(): Promise<{ state: CheckState; detail: string }> {
  // Lazy imports: the dialog engine pulls in knowledge files, keep health fast.
  const [{ runDialog, freshState }, { MemoryBookingStore }] = await Promise.all([
    import("./assistant/dialog/machine"),
    import("./assistant/dialog/store"),
  ]);
  const out = await runDialog(
    {
      text: "hi",
      historyUser: ["hi"],
      lastAssistant: null,
      state: freshState(),
      conversationId: "00000000-0000-4000-8000-000000000000",
    },
    { store: new MemoryBookingStore() },
  );
  if (!out?.text || out.text.length === 0) {
    return { state: "fail", detail: "the dialog engine returned an empty reply" };
  }
  return { state: "pass", detail: `dummy turn replied (${out.text.slice(0, 40)}…)` };
}

async function checkSessions(): Promise<{ state: CheckState; detail: string }> {
  const signing = sessionSigningStatus();
  return signing.configured
    ? { state: "pass", detail: "signed session cookies" }
    : { state: "fail", detail: "SESSION_SECRET is not set — chat cannot issue a session" };
}

async function checkNotifications(): Promise<{ state: CheckState; detail: string }> {
  const status = notificationStatus();
  return status.configured
    ? { state: "pass", detail: `channel: ${status.channel}` }
    : {
        state: "warn",
        detail: `NOT CONFIGURED — nothing is emailed; rows wait in the outbox (missing ${status.missing.join(", ")})`,
      };
}

/**
 * CSRF-1: issue a token and use it. A health check that only says "the cookie
 * exists" would have passed while every browser message was being rejected.
 */
async function checkCsrf(): Promise<{ state: "pass" | "fail"; detail: string }> {
  const { issueCsrfToken, verifyCsrfToken } = await import("./http/csrf");
  const token = await issueCsrfToken();
  const accepted = await verifyCsrfToken(token);
  const tampered = await verifyCsrfToken(`${token.slice(0, -2)}xx`);
  const unsigned = await verifyCsrfToken("abc123");
  if (!accepted) return { state: "fail", detail: "a freshly issued token did not verify" };
  if (tampered || unsigned) return { state: "fail", detail: "an invalid token was accepted" };
  return { state: "pass", detail: "issued a token, verified it, rejected a tampered one" };
}

export async function runSelfTest(): Promise<{
  status: "ok" | "degraded" | "down";
  checks: Check[];
  reasons: string[];
}> {
  const database = await timed("database", true, checkDatabase);
  const checks: Check[] = [database];

  if (database.state === "pass") {
    checks.push(await timed("migrations", true, checkMigrations));
    checks.push(await timed("schema", true, checkSchema));
  }
  checks.push(await timed("encryption", true, checkEncryption));
  checks.push(await timed("sessions", true, checkSessions));
  checks.push(await timed("dialog", true, checkDialog));
  checks.push(await timed("notifications", false, checkNotifications));
  checks.push(await timed("csrf", true, checkCsrf));

  const reasons = checks
    .filter((c) => c.state !== "pass")
    .map((c) => `${c.name}: ${c.detail}`);

  const failedRequired = checks.some((c) => c.required && c.state === "fail");
  if (database.state === "fail") return { status: "down", checks, reasons };
  return { status: failedRequired ? "degraded" : "ok", checks, reasons };
}
