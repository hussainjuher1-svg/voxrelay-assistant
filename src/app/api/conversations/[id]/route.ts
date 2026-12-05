import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/conversations/:id — full history (§12). */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const db = getDb();

  let conversation;
  try {
    [conversation] = await db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.id, id))
      .limit(1);
  } catch {
    return Response.json(
      { error: { code: "invalid_id", message: "Invalid conversation id", retryable: false } },
      { status: 400 },
    );
  }
  if (!conversation) {
    return Response.json(
      { error: { code: "not_found", message: "Conversation not found", retryable: false } },
      { status: 404 },
    );
  }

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
    .where(eq(schema.messages.conversationId, id))
    .orderBy(schema.messages.createdAt);

  return Response.json({
    id: conversation.id,
    locale: conversation.locale,
    summary: conversation.summary,
    topicTrail: conversation.topicTrail,
    messages,
  });
}
