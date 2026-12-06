import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import {
  findOwnedConversation,
  readSessionCookie,
} from "@/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/conversations/:id — full history (§12).
 *
 * Phase R0 (IDOR fix): the id must belong to the signed session cookie.
 * A missing cookie, an unsigned/forged cookie, a non-UUID id and someone
 * else's conversation all return the SAME 404 — so ids cannot be probed and
 * the response says nothing about whether the id exists.
 */
export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const sessionId = readSessionCookie(req);

  const conversation = await findOwnedConversation(id, sessionId).catch(
    () => null,
  );
  if (!conversation) {
    return Response.json(
      { error: { code: "not_found", message: "Conversation not found", retryable: false } },
      { status: 404 },
    );
  }

  const db = getDb();
  const messages = await db
    .select({
      id: schema.messages.id,
      role: schema.messages.role,
      content: schema.messages.content,
      mode: schema.messages.mode,
      language: schema.messages.language,
      model: schema.messages.model,
      createdAt: schema.messages.createdAt,
    })
    .from(schema.messages)
    .where(eq(schema.messages.conversationId, conversation.id))
    .orderBy(schema.messages.createdAt);

  return Response.json({
    id: conversation.id,
    locale: conversation.locale,
    summary: conversation.summary,
    topicTrail: conversation.topicTrail,
    messages,
  });
}
