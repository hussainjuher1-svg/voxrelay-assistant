/**
 * GET /api/debug/dialog?conversationId=<uuid>  (Phase 3, task 8)
 * Dev-only panel data: session state + the step log of the last reply
 * (intent, action, tool, duration, success per step).
 *
 * P0: 404 in production builds (the route does not exist there), and in every
 * other environment it needs an admin session — a debug panel that dumps the
 * dialog state of any conversation you can name is an unauthenticated read,
 * and "it is only dev" stops being true the first time someone deploys a
 * preview. No UI calls this route, so nothing in the app loses access.
 */
import { z } from "zod";
import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { sampleReview } from "@/server/assistant/knowledge/loader";
import { findOwnedConversation, readSessionCookie } from "@/server/session";
import { requireAdmin } from "@/server/admin/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const QuerySchema = z.object({
  conversationId: z.string().uuid(),
});

export async function GET(req: Request) {
  if (process.env.NODE_ENV === "production") {
    return Response.json({ error: { message: "Not found" } }, { status: 404 });
  }

  /* P0: admin only outside production. In production the 404 above already
   * hides the route; here the honest answer is 401 ("log in first"). */
  const denied = await requireAdmin(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const parsed = QuerySchema.safeParse({
    conversationId: url.searchParams.get("conversationId"),
  });
  if (!parsed.success) {
    return Response.json(
      { error: { message: "conversationId (uuid) query param required" } },
      { status: 400 },
    );
  }

  try {
    const db = getDb();
    /* Phase R0: dev panel is still scoped to the caller's own conversation. */
    const owned = await findOwnedConversation(
      parsed.data.conversationId,
      readSessionCookie(req),
    );
    const [conversation] = owned
      ? [{ id: owned.id, topicTrail: owned.topicTrail }]
      : [];
    if (!conversation) {
      return Response.json(
        { error: { message: "conversation not found" } },
        { status: 404 },
      );
    }

    const [lastAssistant] = await db
      .select({
        id: schema.messages.id,
        content: schema.messages.content,
        metadata: schema.messages.metadata,
        createdAt: schema.messages.createdAt,
      })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.conversationId, conversation.id),
          eq(schema.messages.role, "assistant"),
        ),
      )
      .orderBy(desc(schema.messages.createdAt))
      .limit(1);

    const state = (conversation.topicTrail ?? null) as Record<string, unknown> | null;
    const rulesMeta =
      lastAssistant?.metadata && typeof lastAssistant.metadata === "object"
        ? ((lastAssistant.metadata as Record<string, unknown>)["rules"] as
            | Record<string, unknown>
            | undefined)
        : undefined;
    const dialog = rulesMeta?.["dialog"] ?? null;

    return Response.json({
      conversationId: conversation.id,
      // Phase 3B: the (SAMPLE) marker is visible here (and health) only
      sampleReview: sampleReview(),
      state: state
        ? {
            flow: state.flow,
            awaiting: state.awaiting,
            fields: state.fields,
            lastIntent: state.lastIntent,
            frustrationCount: state.frustrationCount,
            unknownCount: state.unknownCount,
            lastBookingId: state.lastBookingId,
            awaitingConfirm: Boolean(state.pendingConfirm),
            knowledgeOffer: state.knowledgeOffer,
          }
        : null,
      lastReply: lastAssistant
        ? {
            id: lastAssistant.id,
            createdAt: lastAssistant.createdAt,
            text: String(lastAssistant.content).slice(0, 400),
            dialog,
          }
        : null,
      stateRaw: state,
    });
  } catch {
    return Response.json(
      { error: { message: "debug endpoint unavailable (database offline?)" } },
      { status: 503 },
    );
  }
}
