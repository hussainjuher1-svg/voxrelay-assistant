import { z } from "zod";
import {
  newSessionCookie,
  readSessionCookie,
  runAssistant,
} from "@/server/assistant/orchestrator";
import { assistantConfig } from "@/server/assistant/config";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/chat — SSE stream (§12).
 * Events: meta, token, citations, replace, done, error.
 */
const BodySchema = z.object({
  conversationId: z.string().uuid().optional(),
  message: z.string().min(1).max(assistantConfig.maxMessageLength),
  locale: z.enum(["en", "bn", "ar"]).optional(),
});

export async function POST(req: Request) {
  const requestId = crypto.randomUUID();
  let body: z.infer<typeof BodySchema>;
  try {
    const json = await req.json();
    const parsed = BodySchema.safeParse(json);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return Response.json(
        {
          error: {
            code: first?.code === "too_big" ? "message_too_long" : "invalid_request",
            message: first?.message ?? "Invalid request",
            retryable: false,
          },
        },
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

  // Session identity via HttpOnly cookie (spec body stays {conversationId?, message, locale?}).
  let setCookie: string | null = null;
  let sessionId = readSessionCookie(req);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    setCookie = newSessionCookie();
  }

  // Phase 3: client IP for the per-IP dialog rate limit.
  const clientIp =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    undefined;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(
          encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
        );
      };
      try {
        for await (const ev of runAssistant({
          message: body.message,
          conversationId: body.conversationId,
          locale: body.locale,
          requestId,
          sessionId,
          clientIp,
        })) {
          send(ev.type, ev);
          if (ev.type === "done" || ev.type === "error") break;
        }
      } catch (err) {
        log("chat.stream_error", {
          requestId,
          name: err instanceof Error ? err.name : "unknown",
        });
        send("error", {
          code: "internal",
          message: "Stream failed. Please try again.",
          retryable: true,
        });
      } finally {
        controller.close();
      }
    },
    cancel() {
      // client disconnected
    },
  });

  const headers = new Headers({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Request-Id": requestId,
  });
  if (setCookie) headers.set("Set-Cookie", setCookie);

  return new Response(stream, { headers });
}
