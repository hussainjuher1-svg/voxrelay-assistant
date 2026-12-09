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
import { prepareQuery, warmEmbedder } from "@/server/assistant/knowledge/embeddings";
import { saveDialogState } from "./dialog/persist";
import { decodeState, encodeState, normalizeState } from "./dialog/state";
import { RulesProvider } from "./providers/llm/rules";
import { classifyZone } from "./providers/rag/zones";
import { shouldSettleModel, UNSETTLED_TURN } from "./providers/rag/gating";
import type { DialogTurnKind } from "./dialog/machine";

/**
 * Stream an already-decided string, word by word.
 *
 * Used when the answer is deterministic and must not be re-derived: it keeps the
 * SSE token events the UI already understands, so the reply still types itself
 * out instead of arriving as a wall of text.
 */
async function* fakeStream(text: string): AsyncGenerator<string> {
  if (!text) return;
  for (const piece of text.match(/\S+\s*/g) ?? [text]) yield piece;
}

/**
 * runAssistant() — the single orchestrator (§7).
 * Pure stages compose here; route handlers contain no business logic.
 *
 * M1 pipeline: validate -> language -> redact -> conversation -> persist user
 * message -> LLM stream -> persist assistant message -> done.
 * M3 adds retrieval; M5 adds router + safety; M6 adds verification.
 */

/**
 * UI-2 — the steps event.
 *
 * One of these is sent before the first token, carrying the dialog steps that
 * ALREADY RAN for this turn: the engine's own step log, its own measured
 * durations, nothing synthesised. The client groups them into the few phases
 * a person recognises and never shows a phase the engine did not run.
 *
 *   steps: [{ step: "detect_intent", ms: 0, ok: true }, …]
 *   tone:  "casual" | "formal" | null   (the tone the reply was written in)
 */
export type AssistantStep = {
  step: string;
  action: string | null;
  ms: number;
  ok: boolean;
};

export type AssistantEvent =
  | { type: "meta"; conversationId: string; mode: string; language: string }
  | { type: "steps"; tone: string | null; totalMs: number; steps: AssistantStep[] }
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

/**
 * The step log of the turn that just ran, or null when the provider does not
 * expose one (a real model has no deterministic step log — it gets no panel
 * rather than an invented one).
 */
function stepsFromProvider(provider: {
  getDebugInfo?: () => Record<string, unknown> | null;
}): AssistantEvent | null {
  const info = provider.getDebugInfo?.() ?? null;
  if (!info || typeof info !== "object") return null;
  const dialog = info["dialog"] as { steps?: unknown } | undefined;
  type RawStep = { step?: unknown; action?: unknown; durationMs?: unknown; success?: unknown };
  const raw: RawStep[] = Array.isArray(dialog?.steps) ? (dialog!.steps as RawStep[]) : [];
  if (raw.length === 0) return null;
  const steps: AssistantStep[] = raw.map((s) => ({
    step: String(s.step ?? ""),
    action: s.action == null ? null : String(s.action),
    ms:
      typeof s.durationMs === "number" && Number.isFinite(s.durationMs)
        ? Math.max(0, Math.round(s.durationMs))
        : 0,
    ok: s.success !== false,
  }));
  if (steps.length === 0) return null;
  return {
    type: "steps",
    tone: typeof info["tone"] === "string" ? (info["tone"] as string) : null,
    totalMs: steps.reduce((n, s) => n + s.ms, 0),
    steps,
  };
}

export type RunAssistantInput = {
  message: string;
  conversationId?: string;
  locale?: string;
  sessionId: string;
  requestId: string;
  /** Phase 3: client IP for the dialog rate limit (per session + per IP). */
  clientIp?: string;
};

/* Phase R0: session identity lives in src/server/session.ts (signed cookie).
 * Re-exported here so existing route imports keep working. */
export {
  readSessionCookie,
  newSessionCookie,
  SESSION_COOKIE,
} from "@/server/session";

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
    /* Phase R0: a conversation belongs to the session that created it — another
     * session's id is never adopted.
     * R1-FIX: but it must not be an error either. A stale tab, a cookie that was
     * cleared, or a proxy that dropped the cookie used to turn every message
     * into "Reply failed."; now the chat simply continues in a fresh
     * conversation for THIS session. */
    if (existing && existing.sessionId !== sessionId) {
      log("chat.conversation_not_owned", { conversationId });
      return createConversation(sessionId, locale);
    }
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
  return createConversation(sessionId, locale);
}

async function createConversation(sessionId: string, locale: string) {
  const [created] = await getDb()
    .insert(schema.conversations)
    .values({ sessionId, locale, topicTrail: [] })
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

    /* The semantic layer is async and retrieval is not: embed the query here,
     * on the async edge, so the synchronous rules pass can pick the vector up by
     * exact text. With the model absent this is a no-op and retrieval stays
     * lexical. Cost measured at p95 ≈ 5 ms once the model is warm. */
    warmEmbedder();
    await prepareQuery(input.message);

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

    /* Phase 6: max conversation length. A runaway chat (or a script) is
     * stopped politely with the human route, not with an error. */
    const assistantTurns = history.filter((m) => m.role === "assistant").length;
    if (assistantTurns >= assistantConfig.maxTurnsPerConversation) {
      const text =
        "This conversation has reached its length limit, so I'll stop here to keep it manageable. " +
        "Start a new chat for anything else, or use Talk to a human to save a request for the team.";
      const [limitRow] = await db
        .insert(schema.messages)
        .values({ conversationId: conversation.id, role: "assistant", content: text, mode })
        .returning({ id: schema.messages.id });
      log("assistant.turn_limit", {
        requestId,
        conversationId: conversation.id,
        turns: assistantTurns,
        limit: assistantConfig.maxTurnsPerConversation,
      });
      yield { type: "token", text };
      yield { type: "done", usage: { promptTokens: 0, completionTokens: 0 }, latencyMs: Date.now() - startedAt, provider: "limit", debug: { limitReached: true, intent: "limit", assistantMessageId: limitRow?.id } };
      return;
    }
    await db.insert(schema.messages).values({
      conversationId: conversation.id,
      role: "user",
      content: redacted,
      mode,
      language,
    });

    const provider = getLLMProvider();

    /**
     * RUN THE RULES ENGINE FIRST, ALWAYS.
     *
     * This is the "safety runs first" guarantee made real. Before this, the
     * orchestrator chose the provider and streamed from it directly: when that
     * provider was a model, nothing had determined whether the turn was a
     * medical question, a price question or an emergency, so those decisions
     * rested on the model's goodwill and on a prompt.
     *
     * Now the deterministic engine answers every turn first, for free, with no
     * network. What it produces is used three ways:
     *
     *   - as the ANSWER, when the turn is Zone 1 (locked), or when no model is
     *     configured, or when synthesis fails — so the user always gets the
     *     checked reply;
     *   - as EVIDENCE for the zone policy, which needs to know whether a flow is
     *     in progress;
     *   - as the fallback handed to the provider, so a model failure degrades to
     *     a correct sentence rather than to nothing.
     *
     * Cost: this is local, deterministic work measured in milliseconds.
     */
    const rules = new RulesProvider();
    let deterministicReply = "";
    let deterministicState: unknown = undefined;
    /** The engine's full debug record — buttons, steps, tone, intent, state. */
    let deterministicDebug: Record<string, unknown> | null = null;
    /** What kind of turn the engine decided this was — see shouldSettleModel. */
    let turnKind: DialogTurnKind = UNSETTLED_TURN;
    try {
      for await (const piece of rules.stream({
        messages: [
          { role: "user" as const, content: redacted },
        ],
        temperature: 0,
        meta: {
          conversationId: conversation.id,
          clientIp: input.clientIp,
          requestId,
          sessionId,
          dialogState: decodeState(conversation.topicTrail),
          userTextRaw: input.message,
          ...(input.locale ? { pickedLocale: input.locale } : {}),
        },
      })) {
        deterministicReply += piece;
      }
      deterministicDebug = rules.getDebugInfo() ?? null;
      deterministicState = deterministicDebug?.dialogState;
      turnKind = rules.getLastTurnKind() ?? UNSETTLED_TURN;
    } catch (err) {
      /* The rules engine failing is a bug, not a user-facing condition: it has
       * no network and no dependencies. Log it rather than failing the turn —
       * but do NOT carry on with an empty reply.
       *
       * "Continue with an empty fallback" was the old reading, and it was wrong
       * in the one case that actually happened: when the deterministic build
       * (`rules`/`auto`, no model to fall back to) lost its knowledge index, the
       * reply was `""`, so the user got a turn that said nothing at all. A failed
       * turn must always say something a person can act on.
       *
       * The reply below is the same honest sentence the engine's own failure
       * path uses (see `evidence()` in dialog/machine.ts), so a bug in the engine
       * reads to the user as the product admitting it does not know — which is
       * true — rather than as silence. */
      log("orchestrator.rules_failed", {
        requestId,
        message: err instanceof Error ? err.message : "unknown",
      });
      if (!deterministicReply.trim()) {
        deterministicReply =
          "Sorry — something went wrong on my side, and I don't want to guess. " +
          "Please try that again, or use Talk to a human and I'll pass it to the team.";
      }
    }

    /**
     * THE ZONE DECISION, WITH BOTH FACTS THE POLICY NEEDS.
     *
     * `inFlow` alone used to be enough, and that was the bug: any turn with a
     * booking open was classified as a database operation and locked, so a
     * question asked mid-booking ("explain how medical interpreting works")
     * never reached the model — and the engine had already answered it by
     * misreading a word as a language name. The engine now reports whether the
     * message was a slot answer or an interruption, and the classifier uses it.
     */
    const inFlow = Boolean(
      (deterministicState as { flow?: string } | undefined)?.flow &&
        (deterministicState as { flow?: string }).flow !== "none",
    );
    const zone = classifyZone(input.message, {
      inFlow,
      /* only an interruption is reported as "not a slot answer"; every other
       * path keeps the historical lock */
      ...(inFlow && turnKind.slotInterrupted ? { slotAnswer: false } : {}),
    });

    /**
     * WHO ANSWERS THIS TURN.
     *
     * `provider.name === "rules"` (or "mock") means there is no model to reach
     * at all: the rules output IS the answer, and streaming it from the
     * provider would run the whole dialog engine a second time. That is the
     * `LLM_PROVIDER=auto`/`rules` path, and it is unchanged — every
     * deterministic gate runs there.
     *
     * With a model configured the question is narrower, and it is NOT "is this
     * Zone 1?". It is "has the deterministic engine already said the last
     * word?" — a booking write, a slot answer, a safety refusal, a linked
     * knowledge answer, or a Zone 1 lock. A greeting, smalltalk, an open-ended
     * prompt and an honest miss are none of those, so they reach the model.
     */
    const providerIsModel = provider.name !== "rules" && provider.name !== "mock";
    const verdict = shouldSettleModel({ zone, turn: turnKind });
    const useDeterministic = !providerIsModel || verdict.settled;
    /* Recorded, not just used: the reason a turn was answered by the rules and
     * not the model is the first question anyone asks about a bad reply, and it
     * used to require reading the source. It rides along with the rest of the
     * engine's record (see RulesDebugInfo.rulesFirst). */
    if (deterministicDebug) {
      deterministicDebug["rulesFirst"] = providerIsModel
        ? `rules-first:${verdict.reason}`
        : "rules-first:no-model";
    }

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
    /* Phase 6: a hard budget per turn. The stream is raced against a timer so a
     * stalled provider cannot hang the UI. */
    const deadline = Date.now() + assistantConfig.turnTimeoutMs;

    /**
     * THE ITERATOR WE ACTUALLY READ FROM.
     *
     * `useDeterministic` covers two very different situations that share one
     * requirement — do not consult a model:
     *
     *   a) there is no model configured (rules/mock), where calling the provider
     *      again would run the whole dialog engine a second time; and
     *   b) the zone policy locked the turn, where the answer must be exactly the
     *      deterministic one.
     *
     * In both cases the text has already been produced above, so it is streamed
     * from memory. `fakeStream` keeps the token events flowing to the UI, which
     * is why the reply still paints instead of appearing all at once.
     */
    const iterator = useDeterministic
      ? fakeStream(deterministicReply)
      : provider.stream({
          messages: llmMessages,
          temperature,
          // Phase 3: dialog session state flows in from topicTrail so a page
          // refresh resumes an in-progress booking flow.
          meta: {
            conversationId: conversation.id,
            clientIp: input.clientIp,
            requestId,
            sessionId,
            /* Phase 2 (§16.9): topic_trail may hold EITHER shape. decodeState
             * flattens a namespaced envelope and passes a legacy flat row
             * through untouched, so a conversation that began on an older build
             * resumes with its booking slots intact. */
            dialogState: decodeState(conversation.topicTrail),
            // raw text for slot extraction (stored messages stay redacted, §12)
            userTextRaw: input.message,
            ...(input.locale ? { pickedLocale: input.locale } : {}),
            /* What the rules engine decided, so the provider can stay a
             * synthesizer instead of becoming the decision-maker. */
            deterministicReply,
            deterministicSettled: useDeterministic,
            zone: zone.zone,
          },
        });
    let stepsEmitted = false;
    while (true) {
      if (Date.now() > deadline) {
        throw new AssistantError(
          "That took longer than expected. Please try again.",
          "turn_timeout",
          true,
          504,
        );
      }
      const next = await Promise.race([
        iterator.next(),
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())),
        ),
      ]);
      if (next === null) {
        throw new AssistantError(
          "That took longer than expected. Please try again.",
          "turn_timeout",
          true,
          504,
        );
      }
      if (next.done) break;
      const chunk = next.value;
      if (!stepsEmitted) {
        stepsEmitted = true;
        /* The engine that produced the words — not `provider`, which on the
         * deterministic path never ran and has no step log at all. */
        const stepsEvent = stepsFromProvider(useDeterministic ? rules : provider);
        if (stepsEvent) yield stepsEvent;
      }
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
    /**
     * ONE DEBUG RECORD, FROM THE ENGINE THAT ACTUALLY RAN.
     *
     * Same mistake as the dialog state, one layer out: reading debug info from
     * `provider` on the deterministic path loses the whole trace — the R9 menu
     * buttons, the "How I answered" step list and its tone, the intent and the
     * flow. The UI then has nothing to render, which is how six browser tests
     * failed at once while every unit test passed.
     */
    const debugInfo =
      useDeterministic && deterministicDebug
        ? deterministicDebug
        : (provider.getDebugInfo?.() ?? null);

    // Phase 3: persist dialog session state to conversations.topicTrail
    // (kept out of message metadata — the state lives with the conversation).
    /**
     * WHERE THE STATE COMES FROM.
     *
     * The rules engine that produced `deterministicReply` is a DIFFERENT
     * instance from `provider` — it has to be, because `provider` may be a model
     * that never ran the dialog engine at all. So on the deterministic path
     * `provider.getDebugInfo()` is null, and reading the state from it lost the
     * booking flow entirely: the reply asked for a date, the date was never
     * recorded, and the next turn started again from the top ("I didn't follow
     * that one"). Found by the R5 HTTP booking scenario.
     *
     * `deterministicState` is the state that engine actually returned, captured
     * with the reply; it is authoritative whenever the deterministic path was
     * taken, and `provider.getDebugInfo()` is authoritative otherwise.
     */
    const dialogState =
      debugInfo && typeof debugInfo === "object" ? debugInfo["dialogState"] : undefined;
    const rulesMeta =
      debugInfo && typeof debugInfo === "object"
        ? Object.fromEntries(
            Object.entries(debugInfo).filter(([k]) => k !== "dialogState"),
          )
        : debugInfo;
    if (dialogState && typeof dialogState === "object") {
      /* P0: optimistic lock on state_version. If another tab (or a retried
       * turn) saved state while this turn was running, this write is stale —
       * saveDialogState refuses it instead of silently erasing the other
       * turn's booking slots, and the next turn re-reads the winner. */
      /* Written in the NAMESPACED envelope (§16.9). A legacy flat row is
       * still readable via decodeState, so old and new rows coexist; this only
       * changes what new writes look like. encodeState/ decodeState are exact
       * inverses apart from normalizeState's own coercion, which is why the
       * round-trip is asserted in tests rather than assumed. */
      await saveDialogState(
        conversation.id,
        encodeState(normalizeState(dialogState)) as unknown as Record<string, unknown>,
        conversation.stateVersion,
      );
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

    /* Phase 6: every "unknown" turn goes into the review queue with its step
     * log, so unknowns can become intents, knowledge entries or eval cases.
     * Stored text is the redacted copy — never the raw message. */
    const turnIntent =
      debugInfo && typeof debugInfo === "object"
        ? (debugInfo["intent"] as string | undefined)
        : undefined;
    /* R9 §3: a request for a topic with no content is queued like an unknown,
     * with the topic id in the intent so the demand is countable —
     * "topic_missing:note-taking" reads straight off the admin queue. */
    const topicReq =
      debugInfo && typeof debugInfo === "object" && debugInfo["topicRequest"]
        ? (debugInfo["topicRequest"] as { id?: string; label?: string; status?: string })
        : null;
    if ((turnIntent === "unknown" || topicReq?.id) && assistantRow?.id) {
      try {
        await db.insert(schema.feedback).values({
          messageId: assistantRow.id,
          conversationId: conversation.id,
          kind: "unknown",
          rating: null,
          intent: topicReq?.id ? `topic_missing:${topicReq.id}` : turnIntent,
          userTextRedacted: redacted,
          stepLog: {
            intent: turnIntent,
            confidence:
              debugInfo && typeof debugInfo === "object"
                ? debugInfo["confidence"]
                : null,
            steps:
              (debugInfo &&
                typeof debugInfo === "object" &&
                ((debugInfo["dialog"] as Record<string, unknown> | undefined)
                  ?.steps as unknown)) ??
              null,
          },
        });
      try {
        /* R1: the admin "unknown queue" table — one row per unanswered turn,
         * redacted text only, closed by an admin once it has been triaged. */
        await db.insert(schema.unknownQueue).values({
          conversationId: conversation.id,
          userTextRedacted: redacted,
          intent: topicReq?.id ? `topic_missing:${topicReq.id}` : turnIntent,
          confidence:
            debugInfo && typeof debugInfo === "object" &&
            typeof debugInfo["confidence"] === "number"
              ? Math.round((debugInfo["confidence"] as number) * 100)
              : null,
          status: "open",
        });
      } catch (e) {
        log("unknown_queue.failed", {
          requestId,
          conversationId: conversation.id,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
      } catch (e) {
        // the queue is best-effort; the reply must never fail because of it
        log("review_queue.failed", {
          requestId,
          conversationId: conversation.id,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
    }

    yield {
      type: "done",
      usage,
      latencyMs,
      provider: provider.name,
      debug: { ...(debugInfo ?? {}), assistantMessageId: assistantRow?.id, conversationId: conversation.id },
    };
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
