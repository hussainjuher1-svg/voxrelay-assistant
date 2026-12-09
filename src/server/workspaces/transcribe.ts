/**
 * Server-side speech-to-text — the cross-browser fallback for Dictate.
 *
 * THE PROBLEM THIS SOLVES
 * The Web Speech API (`SpeechRecognition`) is not one API. It is Chrome's, plus
 * a Safari implementation with different behaviour, plus a Firefox that has
 * shipped it behind flags and then not. In an embedded webview, a locked-down
 * hospital browser, or a page without microphone permissions, it is simply
 * absent. Before this, Dictate showed "this browser cannot dictate — type it"
 * and stopped. That is honest, but it leaves a clinician without the feature.
 *
 * THE PRIVACY SHAPE, WHICH IS THE POINT
 * Audio is a special category of data here: a recording of someone discussing
 * their medical appointment. So:
 *
 *   - it is held in MEMORY only, as a Buffer, for the length of one request;
 *   - it is NEVER written to disk, the database, or a log — `log()` calls in
 *     this module carry byte COUNTS and durations, never content, never a
 *     filename, never a transcript;
 *   - it is forwarded to the provider and the provider is asked not to retain
 *     it (`Retention: none` where the provider honours it);
 *   - the response contains only the recognised text, and the caller drops the
 *     audio when the request ends.
 *
 * The in-memory Buffer is unavoidable — the provider needs the bytes — so the
 * guarantee is stated precisely rather than grandly: nothing durable.
 */
import { assistantConfig } from "@/server/assistant/config";
import { log } from "@/server/lib/logger";

export type TranscribeResult =
  | { ok: true; text: string; language?: string; durationMs?: number }
  | {
      ok: false;
      code:
        | "provider_not_configured"
        | "unsupported_media_type"
        | "payload_too_large"
        | "provider_rate_limited"
        | "provider_auth"
        | "provider_unavailable"
        | "empty_result"
        | "bad_request";
      message: string;
      retryable: boolean;
    };

export const SUPPORTED_MIME = assistantConfig.transcribe.allowedMimeTypes;

/**
 * Is `mime` an audio type we accept?
 *
 * MediaRecorder reports a full type with codecs (`audio/webm;codecs=opus`), so
 * the comparison is on the type/subtype only. Anything outside the allow-list is
 * rejected: this endpoint forwards bytes to a third party, so the check is an
 * allow-list, not a `startsWith("audio/")` guess.
 */
export function isSupportedMime(mime: string): boolean {
  const base = String(mime ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  return SUPPORTED_MIME.includes(base);
}

/** The filename extension the provider infers its decoder from. */
function extensionFor(mime: string): string {
  const base = String(mime).split(";")[0]!.trim().toLowerCase();
  if (base.includes("webm")) return "webm";
  if (base.includes("ogg")) return "ogg";
  if (base.includes("mp4")) return "m4a";
  if (base.includes("mpeg")) return "mp3";
  if (base.includes("flac")) return "flac";
  return "wav";
}

/**
 * Is the fallback available on this deployment?
 *
 * Needs BOTH a key and the switch. The switch exists so an operator can keep a
 * Groq key for the text models while turning OFF audio upload — a real
 * distinction in a clinical setting, where sending a recording to a third party
 * is a policy decision separate from sending typed text.
 */
export function transcribeConfigured(): boolean {
  if ((process.env.TRANSCRIBE_ENABLED ?? "1").trim() === "0") return false;
  return Boolean((process.env.GROQ_API_KEY ?? "").trim());
}

/**
 * Transcribe one utterance.
 *
 * `bytes` is a Buffer that already exists in memory — this function does not
 * create a file, and does not keep a reference after it returns.
 */
export async function transcribeAudio(
  bytes: ArrayBuffer,
  mime: string,
  opts: { language?: string; signal?: AbortSignal } = {},
): Promise<TranscribeResult> {
  const key = (process.env.GROQ_API_KEY ?? "").trim();
  if (!transcribeConfigured() || !key) {
    /* Not an error the user caused: the feature is simply not deployed. Say so
     * in a way the UI can use to hide the fallback rather than offer a button
     * that cannot work. */
    return {
      ok: false,
      code: "provider_not_configured",
      message: "Transcription is not configured on this server.",
      retryable: false,
    };
  }
  if (!isSupportedMime(mime)) {
    return {
      ok: false,
      code: "unsupported_media_type",
      message: "That audio format is not supported.",
      retryable: false,
    };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, code: "bad_request", message: "The recording was empty.", retryable: false };
  }
  if (bytes.byteLength > assistantConfig.transcribe.maxBytes) {
    return {
      ok: false,
      code: "payload_too_large",
      message: "That recording is too long. Try a shorter one.",
      retryable: false,
    };
  }

  const cfg = assistantConfig.transcribe;
  const base = ((process.env.GROQ_BASE_URL ?? "").trim() || cfg.baseUrl).replace(/\/+$/, "");
  const model = (process.env.GROQ_WHISPER_MODEL ?? "").trim() || cfg.model;

  const form = new FormData();
  form.append(
    "file",
    new Blob([bytes], { type: mime.split(";")[0]!.trim() }),
    `utterance.${extensionFor(mime)}`,
  );
  form.append("model", model);
  form.append("response_format", "json");
  if (opts.language) form.append("language", opts.language);

  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${base}/audio/transcriptions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        /* Best-effort request that the provider not retain the audio. Groq
         * documents zero-retention for API inputs; sending the header makes the
         * intent explicit rather than assumed. */
        "X-Retention-Policy": "none",
      },
      body: form,
      signal: opts.signal ?? AbortSignal.timeout(cfg.attemptTimeoutMs ?? 30_000),
    });
  } catch (err) {
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    log("transcribe.network_error", {
      bytes: bytes.byteLength,
      timedOut,
      elapsedMs: Date.now() - started,
    });
    return {
      ok: false,
      code: "provider_unavailable",
      message: timedOut
        ? "Transcription timed out. Try again, or type it."
        : "Could not reach the transcription service.",
      retryable: true,
    };
  }

  if (!res.ok) {
    const status = res.status;
    /* Drain the body for the log's status only. The provider's error text can
     * echo request details, so it is not logged. */
    await res.text().catch(() => "");
    log("transcribe.provider_error", { status, bytes: bytes.byteLength });
    if (status === 401 || status === 403) {
      return {
        ok: false,
        code: "provider_auth",
        message: "Transcription is misconfigured on this server.",
        retryable: false,
      };
    }
    if (status === 429) {
      return {
        ok: false,
        code: "provider_rate_limited",
        message: "Transcription is busy right now. Try again shortly, or type it.",
        retryable: true,
      };
    }
    return {
      ok: false,
      code: "provider_unavailable",
      message: "Transcription is unavailable right now. Type it instead.",
      retryable: true,
    };
  }

  let json: { text?: string; language?: string; duration?: number } | null = null;
  try {
    json = (await res.json()) as { text?: string; language?: string; duration?: number };
  } catch {
    json = null;
  }
  const text = String(json?.text ?? "").trim();
  if (!text) {
    log("transcribe.empty", { bytes: bytes.byteLength });
    return {
      ok: false,
      code: "empty_result",
      message: "I couldn't make out any words in that recording.",
      retryable: true,
    };
  }

  /* Byte count and timing only. Never the transcript: it is clinical speech. */
  log("transcribe.ok", {
    bytes: bytes.byteLength,
    elapsedMs: Date.now() - started,
    chars: text.length,
  });

  return {
    ok: true,
    text,
    ...(json?.language ? { language: json.language } : {}),
    ...(typeof json?.duration === "number" ? { durationMs: Math.round(json.duration * 1000) } : {}),
  };
}
