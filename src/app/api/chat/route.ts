import { z } from "zod";
import {
  newSessionCookie,
  readSessionCookie,
  runAssistant,
} from "@/server/assistant/orchestrator";
import { assistantConfig } from "@/server/assistant/config";
import { sessionSigningStatus } from "@/server/session";
import { log } from "@/server/lib/logger";
import { ALL_LOCALE_IDS, type LocaleId } from "@/i18n";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/chat — SSE stream (§12).
 * Events: meta, token, citations, replace, done, error.
 */
/* P0 / defect 16.6: the accepted locales are the UI's locales. Single-sourced
 * from src/i18n so adding a sixth language to the picker cannot leave the API
 * rejecting it (the old hard-coded ["en","bn","ar"] silently 400'd hi and ur). */
const ACCEPTED_LOCALES = ALL_LOCALE_IDS as [LocaleId, ...LocaleId[]];

const BodySchema = z.object({
  conversationId: z.string().uuid().optional(),
  message: z.string().min(1).max(assistantConfig.maxMessageLength),
  locale: z.enum(ACCEPTED_LOCALES).optional(),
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

  /* Phase R0: the session cookie is signed. Without a signing secret in
   * production the server refuses to issue one — better a clear 503 than a
   * cookie nobody can verify. */
  const signing = sessionSigningStatus();
  if (!signing.configured) {
    return Response.json(
      {
        error: {
          code: "session_unavailable",
          message: "Chat is not configured on this server. Please try later.",
          retryable: true,
        },
      },
      { status: 503 },
    );
  }

  // Session identity via signed HttpOnly cookie (body stays {conversationId?, message, locale?}).
  let setCookie: string | null = null;
  let sessionId = readSessionCookie(req);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    setCookie = newSessionCookie(sessionId);
  }

  /* Phase R0: X-Forwarded-For is only trusted when the deployment declares a
   * proxy (TRUST_PROXY=1). Otherwise the header is attacker-controlled and the
   * IP is unknown — the dialog then rate-limits on the session alone. */
  const clientIp = assistantConfig.trustProxy
    ? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      undefined
    : undefined;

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
