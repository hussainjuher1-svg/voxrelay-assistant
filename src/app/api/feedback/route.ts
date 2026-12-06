import { z } from "zod";
import { getDb, schema } from "@/db";
import { eq } from "drizzle-orm";
import { log } from "@/server/lib/logger";
import { findOwnedConversation, readSessionCookie } from "@/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/feedback — thumbs up/down on an answer (§12). */
const BodySchema = z.object({
  messageId: z.string().uuid(),
  rating: z.union([z.literal(1), z.literal(-1)]),
  comment: z.string().max(500).optional(),
  /* Phase 6: the rating is stored with its conversation and step log so the
   * review export can replay what happened, not just which reply was disliked. */
  conversationId: z.string().uuid().optional(),
  kind: z.enum(["rating", "unknown"]).optional(),
});

export async function POST(req: Request) {
  const requestId = crypto.randomUUID();
  let body: z.infer<typeof BodySchema>;
  try {
    const parsed = BodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return Response.json(
        { error: { code: "invalid_request", message: "Invalid feedback payload", retryable: false } },
        { status: 400 },
      );
    }
    body = parsed.data;
  } catch {
    return Response.json(
      { error: { code: "invalid_json", message: "Invalid JSON body", retryable: false } },
      { status: 400 },
    );
  }

  const db = getDb();
  /* Phase R0: a rating may only be filed against a message in the caller's
   * own conversation. Resolve the conversation first, then check ownership. */
  const sessionId = readSessionCookie(req);
  try {
    /* Phase 6: snapshot the step log and intent from the rated message, so a
     * thumbs-down always arrives with what the engine actually did — even when
     * the client only sends the message id. */
    let stepLog: unknown = null;
    let intent: string | null = null;
    let conversationId = body.conversationId ?? null;
    if (!conversationId || !stepLog) {
      const [msg] = await db
        .select({
          conversationId: schema.messages.conversationId,
          metadata: schema.messages.metadata,
        })
        .from(schema.messages)
        .where(eq(schema.messages.id, body.messageId))
        .limit(1);
      if (msg) {
        conversationId = conversationId ?? msg.conversationId;
        const rules = (msg.metadata as Record<string, unknown> | null)?.["rules"] as
          | Record<string, unknown>
          | undefined;
        const dialog = rules?.["dialog"] as Record<string, unknown> | undefined;
        stepLog = stepLog ?? dialog?.["steps"] ?? null;
        intent = (rules?.["intent"] as string | undefined) ?? null;
      }
    }

    if (!conversationId || !(await findOwnedConversation(conversationId, sessionId))) {
      return Response.json(
        { error: { code: "not_found", message: "Message not found", retryable: false } },
        { status: 404 },
      );
    }

    const [row] = await db
      .insert(schema.feedback)
      .values({
        messageId: body.messageId,
        conversationId,
        kind: body.kind ?? "rating",
        rating: body.rating,
        comment: body.comment ?? null,
        intent,
        stepLog,
      })
      .returning({ id: schema.feedback.id });
    log("feedback.received", { requestId, rating: body.rating, hasComment: !!body.comment });
    return Response.json({ ok: true, id: row?.id });
  } catch {
    return Response.json(
      { error: { code: "feedback_failed", message: "Could not save feedback", retryable: true } },
      { status: 500 },
    );
  }
}
