import { getSql } from "@/db";
import { providerStatus } from "@/server/assistant/providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health — database, extension and provider status (§12).
 * 200 ok | 200 degraded (extension missing) | 503 down (no database).
 */
export async function GET() {
  const timestamp = new Date().toISOString();
  const providers = providerStatus();

  let database: {
    connected: boolean;
    database?: string;
    version?: string;
    pgvector?: string | null;
    error?: string;
  };

  try {
    const sql = getSql();
    const [info] = await sql`SELECT current_database() AS db, version() AS v`;
    const [ext] = await sql`
      SELECT extversion FROM pg_extension WHERE extname = 'vector'
    `;
    database = {
      connected: true,
      database: String(info.db),
      version: String(info.v).match(/PostgreSQL (\S+)/)?.[1] ?? "unknown",
      pgvector: ext ? String(ext.extversion) : null,
    };
  } catch (e) {
    database = {
      connected: false,
      error: e instanceof Error ? e.message : "connection failed",
    };
  }

  if (!database.connected) {
    return Response.json(
      { status: "down", database, providers, timestamp },
      { status: 503 },
    );
  }
  const status = database.pgvector ? "ok" : "degraded";
  return Response.json({ status, database, providers, timestamp });
}
