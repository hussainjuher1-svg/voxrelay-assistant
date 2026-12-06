import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { requireAdmin } from "@/server/admin/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/queue?type=tickets|bookings|unknown|feedback[&limit=100]
 *
 * One endpoint for the four queues the admin page shows. Contacts are always
 * masked here — the encrypted value never leaves the server, and the admin page
 * has no way to ask for it.
 */
export async function GET(req: Request) {
  const denied = await requireAdmin(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const type = url.searchParams.get("type") ?? "tickets";
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 500);
  const db = getDb();

  if (type === "tickets") {
    const rows = await db
      .select({
        id: schema.handoffs.id,
        conversationId: schema.handoffs.conversationId,
        reason: schema.handoffs.reason,
        status: schema.handoffs.status,
        contactMasked: schema.handoffs.contactMasked,
        createdAt: schema.handoffs.createdAt,
      })
      .from(schema.handoffs)
      .orderBy(desc(schema.handoffs.createdAt))
      .limit(limit);
    return Response.json({ type, rows });
  }

  if (type === "bookings") {
    const rows = await db
      .select({
        id: schema.bookings.id,
        reference: schema.bookings.reference,
        service: schema.bookings.service,
        language: schema.bookings.language,
        languageOnRequest: schema.bookings.languageOnRequest,
        date: schema.bookings.date,
        time: schema.bookings.time,
        status: schema.bookings.status,
        urgent: schema.bookings.urgent,
        contactMasked: schema.bookings.contactMasked,
        createdAt: schema.bookings.createdAt,
      })
      .from(schema.bookings)
      .orderBy(desc(schema.bookings.createdAt))
      .limit(limit);
    return Response.json({ type, rows });
  }

  if (type === "unknown") {
    const rows = await db
      .select()
      .from(schema.unknownQueue)
      .orderBy(desc(schema.unknownQueue.createdAt))
      .limit(limit);
    return Response.json({ type, rows });
  }

  if (type === "feedback") {
    const rows = await db
      .select({
        id: schema.feedback.id,
        conversationId: schema.feedback.conversationId,
        kind: schema.feedback.kind,
        rating: schema.feedback.rating,
        comment: schema.feedback.comment,
        intent: schema.feedback.intent,
        createdAt: schema.feedback.createdAt,
      })
      .from(schema.feedback)
      .orderBy(desc(schema.feedback.createdAt))
      .limit(limit);
    return Response.json({ type, rows });
  }

  if (type === "audit") {
    const rows = await db
      .select()
      .from(schema.auditLog)
      .orderBy(desc(schema.auditLog.createdAt))
      .limit(limit);
    return Response.json({ type, rows });
  }

  return Response.json(
    { error: { code: "invalid_type", message: "type must be tickets, bookings, unknown, feedback or audit" } },
    { status: 400 },
  );
}

/** POST /api/admin/queue — close a row ({type, id}). Audited. */
export async function POST(req: Request) {
  const denied = await requireAdmin(req);
  if (denied) return denied;

  let body: { type?: string; id?: string };
  try {
    body = (await req.json()) as { type?: string; id?: string };
  } catch {
    return Response.json({ error: { code: "invalid_request" } }, { status: 400 });
  }
  const { type, id } = body;
  if (!type || !id) {
    return Response.json({ error: { code: "invalid_request" } }, { status: 400 });
  }

  const { currentAdmin, audit } = await import("@/server/admin/auth");
  const actor = await currentAdmin(req);
  const db = getDb();

  if (type === "tickets") {
    const rows = await db
      .update(schema.handoffs)
      .set({ status: "closed" })
      .where(eq(schema.handoffs.id, id))
      .returning({ id: schema.handoffs.id });
    if (!rows[0]) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    await audit(actor, "ticket.closed", { targetType: "handoff", targetId: id });
    return Response.json({ ok: true, id, status: "closed" });
  }

  if (type === "unknown") {
    const rows = await db
      .update(schema.unknownQueue)
      .set({ status: "closed" })
      .where(eq(schema.unknownQueue.id, id))
      .returning({ id: schema.unknownQueue.id });
    if (!rows[0]) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    await audit(actor, "unknown.closed", { targetType: "unknown_queue", targetId: id });
    return Response.json({ ok: true, id, status: "closed" });
  }

  return Response.json(
    { error: { code: "invalid_type", message: "closable types: tickets, unknown" } },
    { status: 400 },
  );
}
