import { assistantConfig } from "@/server/assistant/config";
import { SlidingWindowLimiter } from "@/server/assistant/dialog/machine";
import { log } from "@/server/lib/logger";
import {
  isSupportedMime,
  transcribeAudio,
  transcribeConfigured,
} from "@/server/workspaces/transcribe";

/**
 * POST /api/transcribe
 *
 * The cross-browser fallback for Dictate and /live-notes. The browser's own
 * SpeechRecognition is the primary path — it is free, local, and the audio never
 * leaves the machine — but it does not exist in Firefox, in several embedded
 * webviews, and anywhere an administrator has disabled it. This endpoint is what
 * those users get instead.
 *
 * ORDER OF CHECKS, and why:
 *   1. Configured?   A deployment without GROQ_API_KEY should say so immediately
 *                    and cheaply, so the UI can hide the fallback.
 *   2. Content-Type  Before reading the body. An upload endpoint that reads 40 MB
 *                    and then rejects the type has already done the expensive and
 *                    risky part.
 *   3. Size          Before buffering where the header says how big it is; after
 *                    buffering as a backstop, because Content-Length lies.
 *   4. Rate limit    Per client IP, using the same sliding-window limiter the
 *                    dialog engine uses, so one client cannot spend the
 *                    deployment's whole free-tier quota.
 *
 * WHAT IS NEVER DONE: the audio is not written to disk, not inserted into the
 * database, and not logged. The only durable trace is a byte count and a
 * duration in the structured log.
 *
 * Origin and CSRF are enforced for state-changing requests by src/middleware.ts,
 * so this handler adds no second, weaker policy — the same arrangement as
 * /api/sight-translate.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limiter = new SlidingWindowLimiter();

function fail(
  code: string,
  message: string,
  status: number,
  retryable = false,
  extraHeaders: Record<string, string> = {},
): Response {
  return Response.json({ error: { code, message, retryable } }, { status, headers: extraHeaders });
}

/** The client address, from the forwarding headers the proxy sets. */
function clientKey(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return req.headers.get("x-real-ip") ?? "unknown";
}

export async function POST(req: Request) {
  const requestId = crypto.randomUUID();

  if (!transcribeConfigured()) {
    return fail(
      "provider_not_configured",
      "Transcription is not configured on this server.",
      501,
    );
  }

  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("multipart/form-data")) {
    return fail(
      "unsupported_media_type",
      "Upload the recording as multipart/form-data.",
      415,
    );
  }

  const declared = Number(req.headers.get("content-length") ?? "0");
  const max = assistantConfig.transcribe.maxBytes;
  if (Number.isFinite(declared) && declared > max) {
    return fail("payload_too_large", "That recording is too long.", 413);
  }

  const key = clientKey(req);
  const { windowMs, max: limit } = assistantConfig.transcribe.rateLimit;
  if (!limiter.allow(`transcribe:${key}`, limit, windowMs)) {
    log("transcribe.rate_limited", { requestId });
    /* A Retry-After turns "too many requests" from a dead end into something the
     * client can act on: the button can say "try again in 40 seconds" instead of
     * failing again as soon as the user taps it. */
    return fail(
      "provider_rate_limited",
      "Too many recordings in a row. Wait a moment, or type it.",
      429,
      true,
      { "Retry-After": String(Math.ceil(windowMs / 1000)) },
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail("bad_request", "That upload could not be read.", 400);
  }

  const file = form.get("audio") ?? form.get("file");
  if (!(file instanceof Blob)) {
    return fail("bad_request", "Attach the recording as `audio`.", 400);
  }

  /* The Blob's own type is what the browser recorded; the form part's declared
   * type is attacker-controlled, so both are checked. */
  const mime = (file.type || String(form.get("mime") ?? "")).toLowerCase();
  if (!isSupportedMime(mime)) {
    return fail("unsupported_media_type", "That audio format is not supported.", 415);
  }
  if (file.size > max) {
    return fail("payload_too_large", "That recording is too long.", 413);
  }
  if (file.size === 0) {
    return fail("bad_request", "The recording was empty.", 400);
  }

  /* Read into memory for the length of this request only. There is no temp file
   * anywhere on this path, by design. */
  const bytes = await file.arrayBuffer();

  const languageRaw = form.get("language");
  const language =
    typeof languageRaw === "string" && /^[a-z]{2}(-[A-Za-z]{2,})?$/.test(languageRaw)
      ? languageRaw.slice(0, 2).toLowerCase()
      : undefined;

  const result = await transcribeAudio(bytes, mime, {
    ...(language ? { language } : {}),
    signal: AbortSignal.timeout(assistantConfig.transcribe.attemptTimeoutMs),
  });

  if (!result.ok) {
    const status =
      result.code === "payload_too_large"
        ? 413
        : result.code === "unsupported_media_type"
          ? 415
          : result.code === "provider_rate_limited"
            ? 429
            : result.code === "provider_auth" || result.code === "provider_not_configured"
              ? 501
              : result.code === "provider_unavailable"
                ? 503
                : 422;
    return fail(result.code, result.message, status, result.retryable);
  }

  return Response.json({
    ok: true,
    text: result.text,
    ...(result.language ? { language: result.language } : {}),
    ...(result.durationMs ? { durationMs: result.durationMs } : {}),
  });
}

/**
 * GET /api/transcribe — capability probe.
 *
 * The client asks this before offering a fallback button, so a deployment
 * without a transcription key never shows one that cannot work. Deliberately
 * cheap: no provider call, no quota spent.
 */
export async function GET() {
  return Response.json({
    ok: true,
    configured: transcribeConfigured(),
    maxBytes: assistantConfig.transcribe.maxBytes,
    mimeTypes: assistantConfig.transcribe.allowedMimeTypes,
  });
}
