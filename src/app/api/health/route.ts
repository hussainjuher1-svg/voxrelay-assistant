import { getDb, getSql } from "@/db";
import { runSelfTest } from "@/server/health";
import { notificationStatus } from "@/server/notifications";
import { outboxDepth } from "@/server/outbox/worker";
import { providerStatus } from "@/server/assistant/providers";
import { reviewStatus } from "@/server/assistant/knowledge/loader";
import { quotedStatus } from "@/server/assistant/knowledge/imported";
import { statusCounts } from "@/server/assistant/topics/registry";
import { assistantConfig } from "@/server/assistant/config";
import { adminMode } from "@/server/admin/auth";
import { availableLocales, incompleteLocales, uiTranslationStatus } from "@/i18n";
import { translationReviewStatus } from "@/server/assistant/i18n/status";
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
  /* R1-FIX: real self-test — DB, migrations, schema, keys, a dummy dialog turn. */
  const selfTest = await runSelfTest();
  const providers = providerStatus();
  /* R3: review state is counted HERE and in the debug panel only. Drafts are
   * never served, so this is the one visible trace of them. */
  const sample = reviewStatus();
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

  /* Phase R1: the notification channel and the queue behind it are part of the
   * health contract — an unconfigured channel means "saved for the team", not
   * "someone was emailed". */
  const notify = notificationStatus();
  let queue: Awaited<ReturnType<typeof outboxDepth>> | null = null;
  if (database.connected) {
    try {
      queue = await outboxDepth(getDb());
    } catch {
      queue = null;
    }
  }
  const notifications = {
    channel: notify.channel,
    status: notify.configured ? ("configured" as const) : ("NOT CONFIGURED" as const),
    transports: notify.channels,
    missingEnv: notify.missing,
    queue: queue ?? { pending: 0, failed: 0, sent: 0, oldestPendingAgeSeconds: null },
    detail: notify.configured
      ? "queued in the outbox, sent by the worker"
      : "queued in the outbox only — no mail server or webhook configured",
  };

  const warnings: string[] = [];
  if (!security.session.configured) {
    warnings.push("SESSION_SECRET is not set — chat will refuse to issue sessions");
  }
  if (!notify.configured) {
    warnings.push(
      "no notification channel configured (set NOTIFY_WEBHOOK_URL or SMTP_* + NOTIFY_EMAIL_*) — bookings and tickets stay in the outbox",
    );
  }
  if (queue && queue.failed > 0) {
    warnings.push(`${queue.failed} outbox notification(s) failed permanently`);
  }
  if (sample.approvedByBootstrap > 0) {
    warnings.push(
      `${sample.approvedByBootstrap} approved entries are pre-R3 content approved by a bootstrap marker, not by a named reviewer — see docs/agent-upgrade/r3-report.md`,
    );
  }
  if (sample.draft + sample.reviewed > 0) {
    warnings.push(
      `${sample.draft + sample.reviewed} knowledge entries are not approved (${sample.draft} draft, ${sample.reviewed} reviewed) and are not being served`,
    );
  }
  for (const f of dataFileVersions()) {
    if (f.sha256 === null) warnings.push(`${f.file} is missing`);
  }

  const uptimeSeconds = Math.round((Date.now() - startedAt) / 1000);

  const body = {
    status: selfTest.status as "ok" | "degraded" | "down",
    checks: selfTest.checks,
    reasons: selfTest.reasons,
    notes: [] as string[],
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
    knowledgeReview: sample,
    /* R4: which languages the picker may offer, and the honest fact that every
     * translation shipped this phase is still waiting for a native speaker. */
    languages: {
      available: availableLocales(process.env.NEXT_PUBLIC_LOCALES_ENABLED),
      incomplete: incompleteLocales(process.env.NEXT_PUBLIC_LOCALES_ENABLED),
      strings: uiTranslationStatus(),
      replyVariants: translationReviewStatus(),
    },
    /* R7 B5: the knowledge ladder, counted by level. Level 1 is the
     * expert-approved material; level 2 is imported text quoted verbatim. */
    knowledgeLevels: {
      expert_approved: sample.approved,
      source_quoted: quotedStatus().entries,
      source_quoted_needs_review: quotedStatus().needsReview,
      sources: quotedStatus().sources,
      /* R9: what the menus can offer, and how much of the registry is still a
       * promise. Counts only — no content. */
      topics: statusCounts(),
    },
    /* kept for older monitors; same numbers under the old name */
    sampleReview: sample,
    timestamp,
  };

  if (!database.connected) {
    return Response.json({ ...body, status: "down" }, { status: 503 });
  }
  if (!database.pgvector || knowledge.entries === 0) {
    if (body.status === "ok") body.status = "degraded";
    if (!database.pgvector) body.reasons.push("pgvector extension is not installed");
    if (knowledge.entries === 0) body.reasons.push("knowledge index is empty");
  }
  if (selfTest.status === "ok" && body.status === "ok" && selfTest.reasons.length > 0) {
    // warnings only (e.g. no notification channel) stay visible but do not flip
    // a working system to degraded
    body.notes = selfTest.reasons;
  }
  return Response.json(body, { status: body.status === "down" ? 503 : 200 });
}
