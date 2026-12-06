import { desc, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { requireAdmin } from "@/server/admin/auth";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/export?type=thumbsdown|unknown|all[&format=jsonl]
 *
 * The review queue as JSONL, one row per case:
 *
 *   { id, kind, createdAt, rating, comment, intent, userText, stepLog,
 *     conversationId, transcript: [{ role, content, createdAt }] }
 *
 * `thumbsdown` is every 👎 with its conversation; `unknown` is every turn the
 * engine could not place; `all` is both. Each row is shaped so it can be turned
 * into an eval case (evals/suite/*.jsonl) without editing.
 */
export async function GET(req: Request) {
  const denied = requireAdmin(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const type = url.searchParams.get("type") ?? "all";
  if (!["thumbsdown", "unknown", "all"].includes(type)) {
    return Response.json(
      { error: { code: "invalid_type", message: "type must be thumbsdown, unknown or all" } },
      { status: 400 },
    );
  }
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 500), 2000);

  const db = getDb();
  const rows = await db
    .select()
    .from(schema.feedback)
    .where(
      type === "thumbsdown"
        ? eq(schema.feedback.rating, -1)
        : type === "unknown"
          ? eq(schema.feedback.kind, "unknown")
          : inArray(schema.feedback.kind, ["rating", "unknown"]),
    )
    .orderBy(desc(schema.feedback.createdAt))
    .limit(limit);

  const conversationIds = [
    ...new Set(rows.map((r) => r.conversationId).filter((x): x is string => Boolean(x))),
  ];
  const transcripts = new Map<string, Array<{ role: string; content: string; createdAt: string }>>();
  if (conversationIds.length > 0) {
    const messages = await db
      .select({
        conversationId: schema.messages.conversationId,
        role: schema.messages.role,
        content: schema.messages.content,
        createdAt: schema.messages.createdAt,
      })
      .from(schema.messages)
      .where(inArray(schema.messages.conversationId, conversationIds))
      .orderBy(schema.messages.createdAt);
    for (const m of messages) {
      const list = transcripts.get(m.conversationId) ?? [];
      list.push({
        role: m.role,
        content: m.content,
        createdAt: m.createdAt.toISOString(),
      });
      transcripts.set(m.conversationId, list);
    }
  }

  const keep = type === "unknown" ? rows : rows.filter((r) => r.kind === "rating" ? r.rating === -1 : true);
  const payload = keep.map((r) => {
    const transcript = r.conversationId ? (transcripts.get(r.conversationId) ?? []) : [];
    const lastUser = [...transcript].reverse().find((m) => m.role === "user")?.content ?? null;
    return {
      id: r.id,
      kind: r.kind,
      createdAt: r.createdAt.toISOString(),
      rating: r.rating,
      comment: r.comment,
      intent: r.intent,
      /* the message the rating belongs to: the stored copy, else the last user
       * turn of the conversation (both are already PII-redacted) */
      userText: r.userTextRedacted ?? lastUser,
      stepLog: r.stepLog,
      conversationId: r.conversationId,
      transcript,
    };
  });

  log("review_queue.export", {
    type,
    rows: payload.length,
    conversations: conversationIds.length,
  });

  if (url.searchParams.get("format") === "json") {
    return Response.json({ type, count: payload.length, items: payload });
  }
  return new Response(payload.map((p) => JSON.stringify(p)).join("\n") + "\n", {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="review-${type}-${new Date().toISOString().slice(0, 10)}.jsonl"`,
    },
  });
}
