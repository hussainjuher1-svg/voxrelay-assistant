import { z } from "zod";
import { getDb, schema } from "@/db";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/feedback — thumbs up/down on an answer (§12). */
const BodySchema = z.object({
  messageId: z.string().uuid(),
  rating: z.union([z.literal(1), z.literal(-1)]),
  comment: z.string().max(500).optional(),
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
  try {
    const [row] = await db
      .insert(schema.feedback)
      .values({
        messageId: body.messageId,
        rating: body.rating,
        comment: body.comment,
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
