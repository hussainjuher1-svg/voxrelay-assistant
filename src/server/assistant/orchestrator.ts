import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { assistantConfig } from "./config";
import { detectLanguage, type Language } from "./understand/language";
import { redactPii } from "./understand/redact";
import { SYSTEM_PROMPT, SYSTEM_PROMPT_VERSION } from "./prompts/system.v1";
import { getLLMProvider, providerStatus } from "./providers";
import { estimateTokens } from "./providers/llm/mock";
import { ProviderError, type TokenUsage } from "./providers/types";
import { log } from "@/server/lib/logger";

/**
 * runAssistant() — the single orchestrator (§7).
 * Pure stages compose here; route handlers contain no business logic.
 *
 * M1 pipeline: validate -> language -> redact -> conversation -> persist user
 * message -> LLM stream -> persist assistant message -> done.
 * M3 adds retrieval; M5 adds router + safety; M6 adds verification.
 */

export type AssistantEvent =
  | { type: "meta"; conversationId: string; mode: string; language: string }
  | { type: "token"; text: string }
  | {
      type: "citations";
      citations: Array<{
        id: string;
        title: string;
        section: string | null;
        version: number;
        snippet: string;
      }>;
    }
  | { type: "replace"; text: string }
  | {
      type: "done";
      usage: TokenUsage;
      latencyMs: number;
      /** Phase 1 task 8: provider indicator in the response metadata */
      provider: string;
      debug: Record<string, unknown> | null;
    }
  | { type: "error"; code: string; message: string; retryable: boolean };

export type RunAssistantInput = {
  message: string;
  conversationId?: string;
  locale?: string;
  sessionId: string;
  requestId: string;
  /** Phase 3: client IP for the dialog rate limit (per session + per IP). */
  clientIp?: string;
};

const SESSION_COOKIE = "voxrelay_session";

export function readSessionCookie(req: Request): string | null {
  const cookie = req.headers.get("cookie") ?? "";
  const match = cookie.match(
    new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`),
  );
  return match?.[1] ?? null;
}

export function newSessionCookie(): string {
  return `${SESSION_COOKIE}=${crypto.randomUUID()}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`;
}

export class AssistantError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
    readonly status = 400,
  ) {
    super(message);
    this.name = "AssistantError";
  }
}

function assertValid(message: string): void {
  if (!message.trim()) {
    throw new AssistantError("Message is empty", "empty_message", false, 400);
  }
  if (message.length > assistantConfig.maxMessageLength) {
    throw new AssistantError(
      `Message exceeds ${assistantConfig.maxMessageLength} characters`,
      "message_too_long",
      false,
      400,
    );
  }
}

async function findOrCreateConversation(
  conversationId: string | undefined,
  sessionId: string,
  locale: string,
) {
  const db = getDb();
  if (conversationId) {
    const [existing] = await db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
      .limit(1);
    if (existing) return existing;
  }
  // No conversationId yet: continue this session's latest conversation (§15).
  const [latest] = await db
    .select()
    .from(schema.conversations)
    .where(eq(schema.conversations.sessionId, sessionId))
    .orderBy(desc(schema.conversations.createdAt))
    .limit(1);
  if (latest) return latest;
  const [created] = await db
    .insert(schema.conversations)
    .values({
      sessionId,
      locale,
      topicTrail: [],
    })
    .returning();
  return created!;
}

/**
 * Full conversation history, oldest first.
 * Owner override of §15's 4-turn window: the LLM receives the ENTIRE
 * history on every call (no summary compaction yet).
 */
async function loadHistory(conversationId: string) {
  const db = getDb();
  const rows = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.conversationId, conversationId))
    .orderBy(schema.messages.createdAt);
  return rows;
}

export async function* runAssistant(
  input: RunAssistantInput,
): AsyncGenerator<AssistantEvent> {
  const startedAt = Date.now();
  const { requestId } = input;

  try {
    assertValid(input.message);

    const language: Language = detectLanguage(input.message);
    const redacted = redactPii(input.message);
    const sessionId = input.sessionId;
    if (!sessionId) {
      throw new AssistantError("Missing session", "missing_session", false, 400);
    }

    const conversation = await findOrCreateConversation(
      input.conversationId,
      sessionId,
      input.locale ?? language,
    );
    if (!conversation) {
      throw new AssistantError(
        "Could not create conversation",
        "conversation_failed",
        true,
        500,
      );
    }

    // M5 (router) will classify; until then every turn runs the general
    // pipeline with no retrieval — no platform facts are asserted.
    const mode = "general";

    yield {
      type: "meta",
      conversationId: conversation.id,
      mode,
      language,
    };

    const db = getDb();
    // Load history BEFORE persisting the current message so the current
    // turn appears exactly once (history + explicit append below).
    const history = await loadHistory(conversation.id);
    await db.insert(schema.messages).values({
      conversationId: conversation.id,
      role: "user",
      content: redacted,
      mode,
      language,
    });

    const provider = getLLMProvider();

    const llmMessages = [
      { role: "system" as const, content: SYSTEM_PROMPT },
      ...history.map((m) => ({
        role: m.role === "user" ? ("user" as const) : ("assistant" as const),
        content: m.content,
      })),
      { role: "user" as const, content: redacted },
    ];

    const temperature = assistantConfig.temperature[mode] ?? 0.6;
    let completion = "";
    for await (const chunk of provider.stream({
      messages: llmMessages,
      temperature,
      // Phase 3: dialog session state flows in from topicTrail so a page
      // refresh resumes an in-progress booking flow.
      meta: {
        conversationId: conversation.id,
        clientIp: input.clientIp,
        requestId,
        sessionId,
        dialogState: conversation.topicTrail,
        // raw text for slot extraction (stored messages stay redacted, §12)
        userTextRaw: input.message,
      },
    })) {
      completion += chunk;
      yield { type: "token", text: chunk };
    }

    const latencyMs = Date.now() - startedAt;
    // Prefer provider-reported usage; fall back to estimates (§11).
    const reported = provider.getLastUsage?.() ?? null;
    const usage: TokenUsage = reported ?? {
      promptTokens: estimateTokens(
        llmMessages.map((m) => m.content).join("\n"),
      ),
      completionTokens: estimateTokens(completion),
    };
    const debugInfo = provider.getDebugInfo?.() ?? null;

    // Phase 3: persist dialog session state to conversations.topicTrail
    // (kept out of message metadata — the state lives with the conversation).
    const dialogState =
      debugInfo && typeof debugInfo === "object" ? debugInfo["dialogState"] : undefined;
    const rulesMeta =
      debugInfo && typeof debugInfo === "object"
        ? Object.fromEntries(
            Object.entries(debugInfo).filter(([k]) => k !== "dialogState"),
          )
        : debugInfo;
    if (dialogState && typeof dialogState === "object") {
      await db
        .update(schema.conversations)
        .set({ topicTrail: dialogState })
        .where(eq(schema.conversations.id, conversation.id));
    }

    const [assistantRow] = await db
      .insert(schema.messages)
      .values({
        conversationId: conversation.id,
        role: "assistant",
        content: completion,
        mode,
        language,
        model: provider.model,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        latencyMs,
        metadata: {
          systemPromptVersion: SYSTEM_PROMPT_VERSION,
          verification: null, // groundedness verification arrives at M6
          // Phase 1 task 8: provider/intent/confidence for debugging
          // Phase 3: + dialog steps (intent, action, tool, duration, success)
          ...(rulesMeta ? { rules: rulesMeta } : {}),
        },
      })
      .returning({ id: schema.messages.id });

    log("assistant.turn", {
      requestId,
      conversationId: conversation.id,
      assistantMessageId: assistantRow?.id,
      mode,
      language,
      provider: provider.name,
      model: provider.model,
      ...(debugInfo
        ? {
            intent: debugInfo["intent"],
            confidence: debugInfo["confidence"],
            escalated: debugInfo["escalated"],
            dialogFlow:
              debugInfo["dialog"] && typeof debugInfo["dialog"] === "object"
                ? (debugInfo["dialog"] as Record<string, unknown>)["flow"]
                : undefined,
          }
        : {}),
      latencyMs,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      redacted: redacted !== input.message,
    });

    yield { type: "done", usage, latencyMs, provider: provider.name, debug: debugInfo };
  } catch (err) {
    if (err instanceof AssistantError) {
      log("assistant.error", {
        requestId,
        code: err.code,
        retryable: err.retryable,
      });
      yield {
        type: "error",
        code: err.code,
        message: err.message,
        retryable: err.retryable,
      };
      return;
    }
    if (err instanceof ProviderError) {
      log("assistant.error", {
        requestId,
        code: err.code,
        retryable: err.retryable,
        provider: providerStatus().llm,
      });
      // err.message is constructed by our adapters and never contains keys.
      const messages: Record<string, string> = {
        provider_not_configured:
          "The model is not configured. Set LLM_API_KEY for a real model, or LLM_PROVIDER=mock for offline mode.",
        provider_auth:
          "The model rejected the API key. Check LLM_API_KEY in your environment.",
        provider_timeout: "The model timed out. Please try again.",
        provider_rate_limited:
          "The model service is rate limiting requests. Please try again shortly.",
        provider_unavailable:
          "The model is temporarily unavailable. Please try again.",
        provider_bad_response:
          "The model returned an unexpected response. Please try again.",
      };
      yield {
        type: "error",
        code: err.code,
        message: messages[err.code] ?? err.message,
        retryable: err.retryable,
      };
      return;
    }
    log("assistant.error", {
      requestId,
      code: "internal",
      retryable: true,
      name: err instanceof Error ? err.name : "unknown",
      message: err instanceof Error ? err.message : "unknown error",
    });
    yield {
      type: "error",
      code: "internal",
      message: "Something went wrong while generating a reply. Please try again.",
      retryable: true,
    };
  }
}
