import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { hashContact } from "@/server/crypto/contact";
import { audit } from "@/server/admin/auth";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/privacy/delete-my-data   { reference, contact }
 *
 * Whoever knows the booking reference AND the contact it was made with is the
 * person who made it, so the delete is authorised by knowledge instead of a
 * login. It removes:
 *
 *   - the booking row (ciphertext, hash, mask and all)
 *   - the conversation it came from — messages, feedback, handoffs and
 *     unknown_queue rows cascade from that row
 *
 * and writes one audit_log row. It answers the same way whether the pair was
 * wrong or the booking is already gone, so the endpoint cannot be used to test
 * whether a reference exists.
 */
const Body = z.object({
  reference: z.string().min(3).max(100),
  contact: z.string().min(3).max(200),
});

const LIMIT = { max: 5, windowMs: 60 * 60 * 1000 };
const hits = new Map<string, { n: number; first: number }>();

function limited(ip: string): boolean {
  const now = Date.now();
  const hit = hits.get(ip);
  if (!hit || now - hit.first > LIMIT.windowMs) {
    hits.set(ip, { n: 1, first: now });
    return false;
  }
  hit.n += 1;
  return hit.n > LIMIT.max;
}

function clientIp(req: Request): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    "unknown"
  );
}

const NOT_FOUND = {
  error: {
    code: "not_found",
    message: "No booking matches that reference and contact",
    retryable: false,
  },
};

export async function POST(req: Request) {
  if (limited(clientIp(req))) {
    return Response.json(
      { error: { code: "rate_limited", message: "Too many attempts. Try again later." } },
      { status: 429 },
    );
  }

  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await req.json());
  } catch {
    return Response.json(
      { error: { code: "invalid_request", message: "reference and contact are required" } },
      { status: 400 },
    );
  }

  const db = getDb();
  let contactHash: string;
  try {
    contactHash = hashContact(body.contact);
  } catch {
    return Response.json(
      { error: { code: "unavailable", message: "Deletion is not configured on this server" } },
      { status: 503 },
    );
  }

  const rows = await db
    .select({
      id: schema.bookings.id,
      reference: schema.bookings.reference,
      conversationId: schema.bookings.conversationId,
    })
    .from(schema.bookings)
    .where(
      and(
        eq(schema.bookings.reference, body.reference.trim()),
        eq(schema.bookings.contactHash, contactHash),
      ),
    )
    .limit(1);
  const booking = rows[0];
  if (!booking) {
    log("privacy.delete_miss", { reference: body.reference.slice(0, 40) });
    return Response.json(NOT_FOUND, { status: 404 });
  }

  const deleted = await db.transaction(async (tx) => {
    await tx.delete(schema.bookings).where(eq(schema.bookings.id, booking.id));
    let conversations = 0;
    if (booking.conversationId) {
      const gone = await tx
        .delete(schema.conversations)
        .where(eq(schema.conversations.id, booking.conversationId))
        .returning({ id: schema.conversations.id });
      conversations = gone.length;
    }
    return { bookings: 1, conversations };
  });

  await audit(null, "privacy.delete_my_data", {
    targetType: "booking",
    targetId: booking.reference,
    data: { conversations: deleted.conversations, self_service: true },
  });
  log("privacy.delete_ok", {
    reference: booking.reference,
    conversations: deleted.conversations,
  });

  return Response.json({
    ok: true,
    deleted: {
      bookings: deleted.bookings,
      conversations: deleted.conversations,
      note: "Messages, feedback and tickets attached to that conversation are removed with it.",
    },
  });
}
