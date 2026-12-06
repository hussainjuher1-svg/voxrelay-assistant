import { getSql } from "@/db";
import { providerStatus } from "@/server/assistant/providers";
import { sampleReview } from "@/server/assistant/knowledge/loader";
import { assistantConfig } from "@/server/assistant/config";
import { adminMode } from "@/server/admin/auth";
import { sessionSigningStatus } from "@/server/session";
import {
  dataFileVersions,
  engineVersion,
  knowledgeIndexVersion,
} from "@/server/assistant/version";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const startedAt = Date.now();

/**
 * GET /api/health — what is running, and with which knowledge (§12, §18).
 *
 * 200 ok        database, pgvector and knowledge present
 * 200 degraded  something is missing but the assistant still answers
 * 503 down      no database
 *
 * The body is deliberately boring for monitoring and complete for launch:
 * engine version, knowledge index version, data file versions, provider,
 * limits and retention.
 */
export async function GET() {
  const timestamp = new Date().toISOString();
  const providers = providerStatus();
  // Phase 3B: (SAMPLE) review status is shown HERE and in the debug panel only.
  const sample = sampleReview();
  const knowledge = knowledgeIndexVersion();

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

  const engine = {
    version: engineVersion(),
    provider: providers.llm,
    /** the engine is deterministic and local; nothing here calls a model */
    networkCalls: 0,
  };

  const knowledgeIndex = {
    ...knowledge,
    /** hash over every entry — changes when any answer changes */
    version: knowledge.version,
    note: "sha256 over all knowledge entries, in load order",
  };

  const limits = {
    maxMessageLength: assistantConfig.maxMessageLength,
    maxTurnsPerConversation: assistantConfig.maxTurnsPerConversation,
    perSessionPerMinute: assistantConfig.dialog.rateLimit.sessionPerMin,
    perIpPerMinute: assistantConfig.dialog.rateLimit.ipPerMin,
    turnTimeoutMs: assistantConfig.turnTimeoutMs,
  };

  const privacy = {
    retentionDays: assistantConfig.retentionDays,
    storedMessagesRedacted: true,
    logsRedactEmailsAndPhones: true,
  };

  /* Phase R0: make the security posture visible instead of implied. */
  const security = {
    session: sessionSigningStatus(),
    admin: adminMode(),
    csrf: "origin + double-submit token on state-changing routes",
    headers: "CSP(nonce)/XFO/nosniff/Referrer-Policy/Permissions-Policy",
    rateLimitIpEnforced: assistantConfig.trustProxy,
  };

  /* Phase R0: no notification channel exists yet — say so in the health body
   * so nobody assumes a ticket reaches a human. */
  const notifications = { channel: "none" as const, detail: "queued in database only" };

  const warnings: string[] = [];
  if (!security.session.configured) {
    warnings.push("SESSION_SECRET is not set — chat will refuse to issue sessions");
  }
  if (sample.count > 0) {
    warnings.push(`${sample.count} knowledge entries are still marked sample (owner review pending)`);
  }
  for (const f of dataFileVersions()) {
    if (f.sha256 === null) warnings.push(`${f.file} is missing`);
  }

  const uptimeSeconds = Math.round((Date.now() - startedAt) / 1000);

  const body = {
    status: "ok" as "ok" | "degraded" | "down",
    engine,
    knowledgeIndex,
    dataFiles: dataFileVersions(),
    limits,
    privacy,
    security,
    notifications,
    uptimeSeconds,
    warnings,
    database,
    providers,
    sampleReview: sample,
    timestamp,
  };

  if (!database.connected) {
    return Response.json({ ...body, status: "down" }, { status: 503 });
  }
  if (!database.pgvector || knowledge.entries === 0) {
    body.status = "degraded";
  }
  return Response.json(body);
}
