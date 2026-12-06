import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import {
  newSessionCookie,
  readSessionCookie,
} from "@/server/assistant/orchestrator";
import { log } from "@/server/lib/logger";
import { findOwnedConversation } from "@/server/session";
import { createHandoff } from "@/server/handoffs/create";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/handoff — "Talk to a human" / ticket (§12).
 * Contact is optional and only stored if the user volunteers it.
 */
const BodySchema = z.object({
  conversationId: z.string().uuid().optional(),
  reason: z.string().min(1).max(200),
  contact: z.string().max(200).optional(),
});

export async function POST(req: Request) {
  const requestId = crypto.randomUUID();
  let body: z.infer<typeof BodySchema>;
  try {
    const parsed = BodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return Response.json(
        { error: { code: "invalid_request", message: "Invalid handoff payload", retryable: false } },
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

  let setCookie: string | null = null;
  let sessionId = readSessionCookie(req);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    setCookie = newSessionCookie(sessionId);
  }

  const db = getDb();
  let conversationId = body.conversationId;
  try {
    if (conversationId) {
      /* R0: a ticket may only be filed against the caller's own conversation. */
      const owned = await findOwnedConversation(conversationId, sessionId);
      if (!owned) {
        return Response.json(
          { error: { code: "not_found", message: "Conversation not found", retryable: false } },
          { status: 404 },
        );
      }
    }
    if (!conversationId) {
      const [created] = await db
        .insert(schema.conversations)
        .values({ sessionId, locale: null, topicTrail: [] })
        .returning({ id: schema.conversations.id });
      conversationId = created!.id;
    }

    // R1: handoff + outbox row in one transaction; contact encrypted at rest
    const row = await createHandoff(db, {
      conversationId,
      reason: body.reason,
      contact: body.contact,
    });

    log("handoff.created", {
      requestId,
      conversationId,
      hasContact: !!body.contact,
      contact: row.contactMasked, // masked — never the raw value
    });

    const headers = new Headers({ "Content-Type": "application/json" });
    if (setCookie) headers.set("Set-Cookie", setCookie);
    return new Response(JSON.stringify({ ok: true, id: row?.id, conversationId }), {
      status: 201,
      headers,
    });
  } catch {
    return Response.json(
      { error: { code: "handoff_failed", message: "Could not raise a handoff", retryable: true } },
      { status: 500 },
    );
  }
}
