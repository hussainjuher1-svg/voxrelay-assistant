/**
 * Dialog manager (Phase 3, task 1) — deterministic state machine, no LLM.
 *
 * Per user message: normalize -> detect intent -> update session state ->
 * choose action (reply | retrieve | ask_for_field | call_tool | confirm |
 * handoff) -> execute (retry once on failure) -> check result -> build reply.
 * Hard cap: config.dialog.maxSteps iterations; a failing step retries once,
 * then apologizes and hands off (never showing raw errors).
 *
 * Every operation is logged as a StepLog (intent, action, tool, duration,
 * success) and persisted with the session state for the debug endpoint.
 */
import { assistantConfig } from "../config";
import { classify } from "../rules/classify";
import { decideReply, trailingSameIntentCount } from "../rules/reply";
import { normalize } from "../rules/normalize";
import { knowledgeReply, type KnowledgeAnswer } from "../knowledge/answer";
import {
  extractSlots,
  hasContact,
  contactOf,
  sanitizeUserText,
  type BookingFields,
} from "./slots";
import {
  freshState,
  normalizeState,
  appendSteps,
  firstMissingField,
  REQUIRED_FIELDS,
  type DialogState,
  type StepLog,
} from "./state";
import { callTool, type ToolContext, type ToolResult } from "./tools";
import { formatSlot, isFuture, parseTime } from "./datetime";
import type { BookingStore } from "./store";

/* ------------------------------------------------------------------ */
/* public types                                                        */
/* ------------------------------------------------------------------ */

/** Minimal rate limiter interface (implemented by SlidingWindowLimiter). */
export type RateLimiter = {
  allow(key: string, limit: number, windowMs: number, now?: number): boolean;
};

export type DialogDeps = {
  store: BookingStore;
  now?: () => Date;
  handoff?: (args: {
    reason: string;
    summary: string;
    conversationId?: string;
  }) => Promise<string | null>;
  knowledge?: (
    query: string,
    previous: string | null,
  ) => { text: string; debug: Record<string, unknown> } | null;
  rateLimiter?: RateLimiter;
  maxSteps?: number;
  toolFailures?: Record<string, "once" | "always">;
  injectResults?: Record<string, ToolResult>;
};

export type DialogInput = {
  /** raw user message */
  text: string;
  /** all user messages in the conversation, oldest first (current last) */
  historyUser: string[];
  lastAssistant: string | null;
  /** loaded via normalizeState(topicTrail) */
  state: DialogState;
  conversationId?: string;
  clientIp?: string;
};

export type DialogOutcome = {
  text: string;
  state: DialogState;
  /** step logs produced by THIS call (also appended to state.lastSteps) */
  steps: StepLog[];
  debug: {
    intent: string;
    confidence: number;
    matchedPattern: string | null;
    tone: "casual" | "formal";
    escalated: boolean;
    retrieval?: KnowledgeAnswer["debug"];
    iterations: number;
    rateLimited: boolean;
    flow: string;
    awaiting: string;
  };
};

/* ------------------------------------------------------------------ */
/* rate limiter (in-memory sliding window, per session + per IP)       */
/* ------------------------------------------------------------------ */

export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();

  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(now);
    this.hits.set(key, arr);
    return true;
  }
}

/** Shared limiter for the running server process. */
export const dialogRateLimiter = new SlidingWindowLimiter();

/* ------------------------------------------------------------------ */
/* text helpers                                                        */
/* ------------------------------------------------------------------ */

// Prefix-style so "yes please" / "yes, that's right" count, while
// "please change the date" does NOT (must not trigger a confirm).
const AFFIRM =
  /^(?:yes|yeah|yep|yup|sure|absolutely|of course|go ahead|confirm\w*|correct(?!\s+[a-z]))\b|^y$|^yep$|^sure\.$/i;
const NEG = /^(?:no|nope|nah|not|wrong|n)(?:\s+(?:thanks|really))?(!+|\.*)?$|^(?:that's wrong|not quite)$/i;
const HOW_SHAPE = /^\s*how\b/i;
const BACK = /^(back|go back|previous|prev)(!|\.)?$/;
const START_OVER = /\b(start over|start again|restart|from scratch)\b/;
const BARE_CANCEL = /^(cancel|abort|stop|never mind|nevermind|forget it)( the| my)?( booking| appointment)?(!|\.)?$/;
const CONTINUE = /^(continue|resume|keep going|go on|pick up where we left off)(!|\.)?$/;

function fieldFromWord(w: string): string | null {
  const t = w.trim().toLowerCase();
  if (/^(service|type|mode)$/.test(t)) return "service";
  if (/^(language|lang)$/.test(t)) return "language";
  if (/^(date|day)$/.test(t)) return "date";
  if (/^(time|when)$/.test(t)) return "time";
  if (/^(contact|email|phone|number|address)$/.test(t)) return "contact";
  return null;
}

function askText(field: string): string {
  switch (field) {
    case "service":
      return "What do you need — an on-site, phone, or video interpreter?";
    case "language":
      return "Which language should the interpreter speak?";
    case "date":
      return "What date works for you? (for example: tomorrow, next Monday, or 12 Dec)";
    case "time":
      return "What time should it start? (for example: 3pm or 15:00)";
    case "contact":
      return "What's the best email or phone number to reach you?";
    case "cancel_id":
      return "What's the booking id? (it looks like BK-…)";
    case "cancel_contact":
      return "And the contact email or phone number on the booking?";
    default:
      return "What would you like to do?";
  }
}

function fieldLines(f: BookingFields): string[] {
  const lines: string[] = [];
  if (f.service) lines.push(`Service: ${f.service}`);
  if (f.language) lines.push(`Language: ${f.language}`);
  if (f.date) lines.push(`Date: ${formatSlot(f.date, null)}`);
  if (f.time) lines.push(`Time: ${f.time}`);
  if (f.durationMinutes) lines.push(`Duration: ${f.durationMinutes} minutes`);
  const c = contactOf(f);
  if (c) lines.push(`Contact: ${c}`);
  if (f.name) lines.push(`Name: ${f.name}`);
  return lines;
}

function summaryText(f: BookingFields): string {
  const lines = fieldLines(f)
    .map((l) => `• ${l}`)
    .join("\n");
  return `Here's your booking summary:\n${lines}\n\nDoes everything look right? Reply "yes" to confirm, or tell me what to change.`;
}

function describeFields(f: BookingFields): string {
  const parts = fieldLines(f);
  return parts.length > 0 ? parts.join("; ") : "none yet";
}

/* ------------------------------------------------------------------ */
/* engine                                                              */
/* ------------------------------------------------------------------ */

type Decision =
  | { kind: "reply"; text: string; action: string }
  | {
      kind: "tool";
      tool: string;
      args: Record<string, unknown>;
      action: string;
      /** append a booking offer after a successful knowledge answer */
      offerBooking?: boolean;
      /** appended to the reply when the tool answer comes back (off-topic return) */
      backSuffix?: string;
    }
  | { kind: "handoff"; reason: string; apology: string; action: string };

export async function runDialog(
  input: DialogInput,
  deps: DialogDeps,
): Promise<DialogOutcome> {
  const now = deps.now?.() ?? new Date();
  const maxSteps = deps.maxSteps ?? assistantConfig.dialog.maxSteps;
  const retryLimit = assistantConfig.dialog.toolRetries;
  const steps: StepLog[] = [];
  const history = input.historyUser.length > 0
    ? input.historyUser
    : [input.text];
  const prevUserText =
    history.length >= 2 ? history[history.length - 2]! : null;

  let state: DialogState = { ...input.state, fieldAttempts: { ...input.state.fieldAttempts } };
  let rateLimited = false;
  let retrieval: DialogOutcome["debug"]["retrieval"];
  let intent = "unknown";
  let confidence = 0;
  let matchedPattern: string | null = null;
  let tone: "casual" | "formal" = "casual";
  let escalated = false;
  let iterations = 0;

  const push = (s: Omit<StepLog, "durationMs"> & { durationMs?: number }) => {
    steps.push({ durationMs: 0, ...s });
  };
  const timed = async <T>(
    step: StepLog["step"],
    extra: Partial<StepLog>,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    const t0 = Date.now();
    try {
      const out = await fn();
      push({ step, success: true, durationMs: Date.now() - t0, ...extra });
      return out;
    } catch (err) {
      push({
        step,
        success: false,
        durationMs: Date.now() - t0,
        note: err instanceof Error ? err.message : String(err),
        ...extra,
      });
      throw err;
    }
  };

  /* ---------- phase A: normalize ---------- */
  const clean = sanitizeUserText(input.text, 500);
  await timed("normalize", { note: `chars=${clean.length}` }, () => undefined);

  /* ---------- rate limit (per session + per IP) ---------- */
  const rlCfg = assistantConfig.dialog.rateLimit;
  if (deps.rateLimiter && (input.conversationId || input.clientIp)) {
    const sessionOk = input.conversationId
      ? deps.rateLimiter.allow(
          `session:${input.conversationId}`,
          rlCfg.sessionPerMin,
          60_000,
        )
      : true;
    const ipOk = input.clientIp
      ? deps.rateLimiter.allow(`ip:${input.clientIp}`, rlCfg.ipPerMin, 60_000)
      : true;
    if (!sessionOk || !ipOk) {
      rateLimited = true;
      const text =
        "You're sending messages very quickly — let's pause for a minute, then try again. If it's urgent, use the Talk to a human button.";
      push({
        step: "build_reply",
        action: "rate_limited",
        durationMs: 0,
        success: true,
      });
      state = appendSteps(state, steps);
      state = { ...state, lastReply: text };
      return {
        text,
        state,
        steps,
        debug: {
          intent: "unknown",
          confidence: 0,
          matchedPattern: null,
          tone,
          escalated: false,
          iterations: 0,
          rateLimited: true,
          flow: state.flow,
          awaiting: state.awaiting,
        },
      };
    }
  }

  /* ---------- phase B: detect intent ---------- */
  const tDetect = Date.now();
  const cls = classify(clean);
  push({
    step: "detect_intent",
    intent: cls.intent,
    durationMs: Date.now() - tDetect,
    success: true,
    note: `conf=${cls.confidence.toFixed(3)}`,
  });
  intent = cls.intent;
  confidence = cls.confidence;
  matchedPattern = cls.matchedPattern;

  /* ---------- phase C: update session state ---------- */
  await timed(
    "update_session_state",
    { intent },
    () => {
      if (cls.intent === "unknown") state.unknownCount += 1;
      if (cls.intent === "insult_frustration") state.frustrationCount += 1;
      state.lastIntent = cls.intent;
    },
  );

  /* ---------- tool context ---------- */
  const toolCtx: ToolContext = {
    store: deps.store,
    conversationId: input.conversationId,
    failTools: deps.toolFailures,
    injectResults: deps.injectResults,
    previousUserText: prevUserText,
    knowledge: (q, prev) => {
      const fn =
        deps.knowledge ??
        ((query: string, p: string | null) => {
          const a = knowledgeReply(query, p);
          return a ? { text: a.text, debug: a.debug as Record<string, unknown> } : null;
        });
      return fn(q, prev);
    },
    handoff: async (args) =>
      deps.handoff
        ? deps.handoff({
            reason: args.reason,
            summary: args.summary,
            conversationId: input.conversationId,
          })
        : null,
  };

  const conversationSummary = (): string => {
    const recent = history
      .slice(-3)
      .map((h) => sanitizeUserText(h, 60))
      .join(" | ");
    return sanitizeUserText(
      `flow=${state.flow}; awaiting=${state.awaiting}; fields: ${describeFields(state.fields)}; lastIntent=${state.lastIntent}; unknowns=${state.unknownCount}; frustrations=${state.frustrationCount}; recent: ${recent}`,
      500,
    );
  };

  const handoffReply = (apology: string, ticket: string | null): string => {
    const next = ticket
      ? `A human will pick up this conversation (ticket ${ticket.slice(0, 8)}).`
      : "I've flagged this for the team — please use the Talk to a human button to raise a ticket now.";
    return `${apology}\n\n${next} You can keep typing here in the meantime.`;
  };

  /* ---------- shared: answer an off-topic / idle message ---------- */
  const decideIdle = (current: string): Decision => {
    const trailing = trailingSameIntentCount(history, intent);
    if (intent === "unknown") {
      if (trailing >= assistantConfig.rules.escalateAfter) {
        return {
          kind: "handoff",
          reason: "repeated_unrecognized_messages",
          apology: "I'm sorry — I keep not understanding, and I don't want to keep you stuck.",
          action: "handoff",
        };
      }
      return {
        kind: "tool",
        tool: "search_knowledge",
        args: { query: current },
        action: "retrieve",
      };
    }
    if (intent === "insult_frustration") {
      if (trailing >= assistantConfig.rules.escalateAfter) {
        return {
          kind: "handoff",
          reason: "user_frustrated",
          apology: "I'm sorry this has been frustrating — let me hand this to the team.",
          action: "handoff",
        };
      }
    }
    const d = decideReply({
      currentMessage: current,
      historyUserMessages: history,
      lastAssistantReply: input.lastAssistant,
    });
    tone = d.tone;
    escalated = d.escalated;
    return { kind: "reply", text: d.text, action: "reply" };
  };

  /* ---------- booking helpers ---------- */
  const askField = (field: string, prefix?: string): Decision => {
    // email/phone issues are contact-slot re-asks with a reason
    const key = field === "email" || field === "phone" ? "contact" : field;
    const q = askText(key);
    state.awaiting = key as DialogState["awaiting"];
    state.pendingQuestion = q;
    const idx = REQUIRED_FIELDS.indexOf(key as never);
    if (idx >= 0) state.askedIndex = idx;
    return {
      kind: "reply",
      text: prefix ? `${prefix} ${q}` : q,
      action: `ask_for_field:${field}`,
    };
  };

  const clearBooking = (opts?: { keepFlow?: boolean }) => {
    state.fields = {};
    state.fieldAttempts = {};
    state.askedIndex = 0;
    state.pendingConfirm = null;
    state.offeredAlternatives = [];
    state.awaiting = "none";
    state.pendingQuestion = null;
    if (!opts?.keepFlow) state.flow = "none";
  };

  const clearField = (field: string) => {
    if (field === "contact") {
      delete state.fields.email;
      delete state.fields.phone;
    } else {
      delete (state.fields as Record<string, unknown>)[field];
    }
  };

  const mergeSlots = (slots: BookingFields) => {
    for (const [k, v] of Object.entries(slots)) {
      if (v === undefined) continue;
      if (k === "language" && slots.languageSupported === false) continue;
      (state.fields as Record<string, unknown>)[k] = v;
      delete state.fieldAttempts[k];
      if (k === "email" || k === "phone") delete state.fieldAttempts.contact;
    }
    if (slots.language && slots.languageSupported) {
      delete state.fieldAttempts.language;
    }
  };

  const availabilityArgs = (): Record<string, unknown> => ({
    date: state.fields.date!,
    time: state.fields.time!,
    language: state.fields.language!,
    service: state.fields.service!,
  });

  const checkFutureOrAsk = (): Decision | null => {
    const f = state.fields;
    if (f.date && f.time && !isFuture(f.date, f.time, now)) {
      delete f.time;
      delete f.timeRaw;
      state.fieldAttempts.time = (state.fieldAttempts.time ?? 0) + 1;
      if ((state.fieldAttempts.time ?? 0) > assistantConfig.dialog.invalidFieldReasks) {
        return {
          kind: "handoff",
          reason: "invalid_time_repeated",
          apology: "I'm sorry — that time keeps coming up as already past.",
          action: "handoff",
        };
      }
      return askField(
        "time",
        `${f.date} at that time is in the past — please pick another time (for example: 3pm or 15:00).`,
      );
    }
    return null;
  };

  /* ---------- booking flow turn ---------- */
  const bookingTurn = async (
    lastTool: { name: string; result: ToolResult; decision: Decision } | null,
  ): Promise<Decision> => {
    // 1) consume the previous tool result
    if (lastTool) {
      const r = lastTool.result;
      if (lastTool.name === "check_availability" && r.ok) {
        const available = Boolean(r.data.available);
        const alternatives = Array.isArray(r.data.alternatives)
          ? (r.data.alternatives as string[])
          : [];
        if (available) {
          state.awaiting = "confirm";
          state.pendingConfirm = { ...state.fields };
          state.offeredAlternatives = [];
          state.pendingQuestion = "Does everything look right? Reply \"yes\" to confirm.";
          return {
            kind: "reply",
            text: summaryText(state.fields),
            action: "confirm",
          };
        }
        state.offeredAlternatives = alternatives;
        if (alternatives.length > 0) {
          state.awaiting = "alternative";
          const list = alternatives.map((t) => `• ${t}`).join("\n");
          const q = `That slot is already taken (${state.fields.date} at ${state.fields.time}). How about one of these instead?\n${list}\n\nWhich time works for you?`;
          state.pendingQuestion = q;
          return { kind: "reply", text: q, action: "ask_for_field:time" };
        }
        state.awaiting = "none";
        const q =
          "That slot is already taken and I don't have another time that day — tell me a different time, or use Talk to a human.";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:time" };
      }
      if (lastTool.name === "create_booking" && r.ok) {
        const id = String(r.data.id);
        state.lastBookingId = id;
        const f = state.pendingConfirm ?? state.fields;
        const details = fieldLines(f).join(", ");
        clearBooking();
        return {
          kind: "reply",
          text: `Done — your booking is confirmed: ${id} — ${details}. Anything else I can help with?`,
          action: "booking_created",
        };
      }
    }

    const text = clean;
    const n = normalize(text);

    // 2) mid-flow commands
    if (START_OVER.test(n)) {
      const flow = state.flow;
      clearBooking({ keepFlow: flow === "booking" });
      if (flow === "booking") {
        state.flow = "booking";
        return askField("service", "Starting over.");
      }
      state.flow = "cancel_lookup";
      state.awaiting = "cancel_id";
      state.pendingQuestion = askText("cancel_id");
      return { kind: "reply", text: `Starting over. ${askText("cancel_id")}`, action: "ask_for_field:cancel_id" };
    }
    if (BARE_CANCEL.test(n)) {
      clearBooking();
      return {
        kind: "reply",
        text: "Okay — I've stopped that. Nothing was booked.",
        action: "abort",
      };
    }
    if (BACK.test(n)) {
      const cur = state.awaiting;
      let idx: number;
      if (cur === "confirm") idx = REQUIRED_FIELDS.length - 1;
      else if (cur === "alternative") idx = REQUIRED_FIELDS.indexOf("time");
      else {
        const i = REQUIRED_FIELDS.indexOf(cur as never);
        idx = i >= 0 ? Math.max(0, i - 1) : Math.max(0, state.askedIndex - 1);
      }
      const field = REQUIRED_FIELDS[Math.max(0, idx)]!;
      clearField(field);
      state.awaiting = "none";
      state.pendingConfirm = null;
      return askField(field);
    }
    const changeMatch = n.match(/\bchange\s+(?:the\s+)?(?:my\s+)?([a-z]+)/);
    if (changeMatch) {
      const field = fieldFromWord(changeMatch[1] ?? "");
      if (field) {
        clearField(field);
        state.pendingConfirm = null;
        state.awaiting = "none";
        return askField(field);
      }
      return {
        kind: "reply",
        text: "I can change the service, language, date, time, or contact — which one?",
        action: "ask_for_field",
      };
    }
    if (CONTINUE.test(n) && state.awaiting !== "confirm") {
      const q = state.pendingQuestion ?? askText(firstMissingField(state.fields));
      return { kind: "reply", text: q, action: "ask_for_field" };
    }

    // 3) confirmation yes/no
    if (state.awaiting === "confirm") {
      if (AFFIRM.test(n)) {
        const f = state.pendingConfirm ?? state.fields;
        const key = sanitizeUserText(
          `${input.conversationId ?? "anon"}|${f.date}|${f.time}|${f.language}|${f.service}|${contactOf(f) ?? ""}`,
          200,
        );
        return {
          kind: "tool",
          tool: "create_booking",
          action: "call_tool",
          args: {
            service: f.service,
            language: f.language,
            date: f.date,
            time: f.time,
            durationMinutes: f.durationMinutes ?? null,
            contact: contactOf(f),
            name: f.name,
            idempotencyKey: key.length >= 4 ? key : undefined,
          },
        };
      }
      if (NEG.test(n)) {
        // don't destroy the flow — invite a specific change
        return {
          kind: "reply",
          text: "No problem — tell me what to change (service, language, date, time, or contact), or say start over.",
          action: "ask_for_field",
        };
      }
      // otherwise: falls through to extraction (user is changing something)
    }

    // 4) alternative slot picking
    if (state.awaiting === "alternative") {
      const t = parseTime(text);
      if (t && t.hm !== "invalid") {
        state.fields.time = t.hm;
        state.fields.timeRaw = t.raw;
        state.awaiting = "none";
        return {
          kind: "tool",
          tool: "check_availability",
          action: "call_tool",
          args: availabilityArgs(),
        };
      }
    }

    // 5) slot extraction
    const { slots, issues } = extractSlots(text, now);
    const hadNew =
      Object.keys(slots).length > 0 || issues.length > 0;
    if (hadNew) mergeSlots(slots);

    if (issues.length > 0) {
      const issue = issues[0]!;
      const attempts = state.fieldAttempts[issue.field] ?? 0;
      state.fieldAttempts[issue.field] = attempts + 1;
      if (attempts >= assistantConfig.dialog.invalidFieldReasks) {
        return {
          kind: "handoff",
          reason: "invalid_value_repeated",
          apology: "I'm sorry — I still can't get that detail right, so I've passed this to the team.",
          action: "handoff",
        };
      }
      const ask = askField(issue.field);
      return {
        kind: "reply",
        text: `${issue.reason} ${ask.kind === "reply" ? ask.text : askText(issue.field)}`,
        action: `ask_for_field:${issue.field}`,
      };
    }

    // 6) next missing field, or availability check
    const missing = firstMissingField(state.fields);
    if (missing !== "none") {
      return askField(missing);
    }
    const futureIssue = checkFutureOrAsk();
    if (futureIssue) return futureIssue;
    if (!hasContact(state.fields)) return askField("contact");
    return {
      kind: "tool",
      tool: "check_availability",
      action: "call_tool",
      args: availabilityArgs(),
    };
  };

  /* ---------- cancel flow turn ---------- */
  const cancelTurn = async (
    lastTool: { name: string; result: ToolResult; decision: Decision } | null,
  ): Promise<Decision> => {
    if (lastTool) {
      const r = lastTool.result;
      if (lastTool.name === "get_booking" && r.ok) {
        if (r.data.found && r.data.booking) {
          const b = r.data.booking as Record<string, unknown>;
          state.cancelTarget = {
            id: String(b.id),
            service: String(b.service),
            date: String(b.date),
            time: String(b.time),
            contact: String(b.contact),
          };
          state.awaiting = "cancel_confirm";
          const t = state.cancelTarget;
          const q = `Cancel booking ${t.id} (${t.service}, ${formatSlot(t.date, t.time)})? Reply yes or no.`;
          state.pendingQuestion = q;
          return { kind: "reply", text: q, action: "confirm" };
        }
        const attempts = state.fieldAttempts.cancelLookup ?? 0;
        state.fieldAttempts.cancelLookup = attempts + 1;
        if (attempts >= assistantConfig.dialog.invalidFieldReasks) {
          return {
            kind: "handoff",
            reason: "lookup_failed_repeated",
            apology: "I'm sorry — I couldn't find that booking with the details given.",
            action: "handoff",
          };
        }
        // retry once: ask for id + contact again from the top
        state.awaiting = "cancel_id";
        state.cancelTarget = null;
        const q =
          "I couldn't find a booking with that id and contact — please check them and send both again (id looks like BK-…).";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
      }
      if (lastTool.name === "cancel_booking" && r.ok) {
        if (r.data.cancelled && r.data.booking) {
          const id = String((r.data.booking as Record<string, unknown>).id);
          state.flow = "none";
          state.awaiting = "none";
          state.cancelTarget = null;
          state.pendingQuestion = null;
          return {
            kind: "reply",
            text: `Booking ${id} has been cancelled. Anything else I can help with?`,
            action: "booking_cancelled",
          };
        }
        return {
          kind: "handoff",
          reason: "cancel_failed",
          apology: "I'm sorry — the cancellation didn't go through.",
          action: "handoff",
        };
      }
    }

    const text = clean;
    const n = normalize(text);

    if (START_OVER.test(n)) {
      state.cancelTarget = null;
      state.awaiting = "cancel_id";
      state.fieldAttempts.cancelLookup = 0;
      state.pendingQuestion = askText("cancel_id");
      return { kind: "reply", text: `Starting over. ${askText("cancel_id")}`, action: "ask_for_field:cancel_id" };
    }
    if (BARE_CANCEL.test(n) && state.awaiting !== "cancel_confirm") {
      state.flow = "none";
      state.awaiting = "none";
      state.cancelTarget = null;
      return { kind: "reply", text: "Okay — I've stopped. Nothing was cancelled.", action: "abort" };
    }

    if (state.awaiting === "cancel_confirm") {
      if (AFFIRM.test(n) && state.cancelTarget) {
        return {
          kind: "tool",
          tool: "cancel_booking",
          action: "call_tool",
          args: { id: state.cancelTarget.id, contact: state.cancelTarget.contact },
        };
      }
      if (NEG.test(n)) {
        state.flow = "none";
        state.awaiting = "none";
        state.cancelTarget = null;
        return { kind: "reply", text: "Okay — nothing was cancelled.", action: "abort" };
      }
    }

    // id extraction (BK-…) — contact may arrive in the same message
    const idMatch = text.match(/\b(BK-[A-Za-z0-9-]+)\b/);
    if (state.awaiting === "cancel_id" || (!state.awaiting && !state.cancelTarget)) {
      if (idMatch) {
        state.cancelTarget = { id: idMatch[1]!, service: "", date: "", time: "", contact: "" };
        const { slots } = extractSlots(text, now);
        const contact = slots.email ?? slots.phone;
        if (contact) {
          state.cancelTarget.contact = contact;
          state.awaiting = "cancel_contact";
          return {
            kind: "tool",
            tool: "get_booking",
            action: "call_tool",
            args: { id: state.cancelTarget.id, contact },
          };
        }
        state.awaiting = "cancel_contact";
        const q = askText("cancel_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      if (state.awaiting !== "cancel_id") {
        state.flow = "cancel_lookup";
        state.awaiting = "cancel_id";
        const q = askText("cancel_id");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
      }
      const q = askText("cancel_id");
      state.pendingQuestion = q;
      return { kind: "reply", text: `I need the booking id first. ${q}`, action: "ask_for_field:cancel_id" };
    }

    if (state.awaiting === "cancel_contact") {
      const { slots, issues } = extractSlots(text, now);
      const contact = slots.email ?? slots.phone;
      if (issues.length > 0 && !contact) {
        const issue = issues[0]!;
        const q = `${issue.reason} ${askText("cancel_contact")}`;
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      if (!contact) {
        const q = askText("cancel_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      state.cancelTarget = { ...state.cancelTarget!, contact };
      return {
        kind: "tool",
        tool: "get_booking",
        action: "call_tool",
        args: { id: state.cancelTarget.id, contact },
      };
    }

    // not awaiting anything specific — ask for the id
    state.flow = "cancel_lookup";
    state.awaiting = "cancel_id";
    const q = askText("cancel_id");
    state.pendingQuestion = q;
    return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
  };

  /* ---------- idle turn (no flow) ---------- */
  const idleTurn = async (): Promise<Decision> => {
    // knowledge offer awaiting yes/no
    if (state.knowledgeOffer) {
      const n = normalize(clean);
      state.knowledgeOffer = false;
      if (AFFIRM.test(n)) {
        state.flow = "booking";
        state.fields = {};
        state.fieldAttempts = {};
        state.awaiting = "none";
        const { slots, issues } = extractSlots(clean, now);
        mergeSlots(slots);
        if (issues.length > 0) {
          const issue = issues[0]!;
          state.fieldAttempts[issue.field] = 1;
          const ask = askField(issue.field);
          return {
            kind: "reply",
            text: `${issue.reason} ${ask.kind === "reply" ? ask.text : askText(issue.field)}`,
            action: `ask_for_field:${issue.field}`,
          };
        }
        const missing = firstMissingField(state.fields);
        if (missing !== "none") return askField(missing);
        return {
          kind: "tool",
          tool: "check_availability",
          action: "call_tool",
          args: availabilityArgs(),
        };
      }
      if (NEG.test(n)) {
        return {
          kind: "reply",
          text: "No problem — just say “book” whenever you're ready.",
          action: "reply",
        };
      }
      // other message: fall through to normal idle handling
    }

    // idempotent double-yes
    const n = normalize(clean);
    if (AFFIRM.test(n) && state.lastBookingId) {
      return {
        kind: "reply",
        text: `That's already confirmed — booking ${state.lastBookingId} exists. Anything else I can help with?`,
        action: "reply",
      };
    }

    if (intent === "booking_request") {
      if (HOW_SHAPE.test(clean.trim())) {
        return {
          kind: "tool",
          tool: "search_knowledge",
          args: { query: clean },
          action: "retrieve",
          offerBooking: true,
        };
      }
      state.flow = "booking";
      state.fields = {};
      state.fieldAttempts = {};
      state.awaiting = "none";
      const { slots, issues } = extractSlots(clean, now);
      mergeSlots(slots);
      if (issues.length > 0) {
        const issue = issues[0]!;
        state.fieldAttempts[issue.field] = 1;
        const ask = askField(issue.field);
        return {
          kind: "reply",
          text: `${issue.reason} ${ask.kind === "reply" ? ask.text : askText(issue.field)}`,
          action: `ask_for_field:${issue.field}`,
        };
      }
      const missing = firstMissingField(state.fields);
      if (missing !== "none") return askField(missing);
      const futureIssue = checkFutureOrAsk();
      if (futureIssue) return futureIssue;
      return {
        kind: "tool",
        tool: "check_availability",
        action: "call_tool",
        args: availabilityArgs(),
      };
    }

    if (intent === "cancel_request") {
      if (HOW_SHAPE.test(clean.trim())) {
        return {
          kind: "tool",
          tool: "search_knowledge",
          args: { query: clean },
          action: "retrieve",
        };
      }
      state.flow = "cancel_lookup";
      state.awaiting = "cancel_id";
      const idMatch = clean.match(/\b(BK-[A-Za-z0-9-]+)\b/);
      if (idMatch) {
        state.cancelTarget = { id: idMatch[1]!, service: "", date: "", time: "", contact: "" };
        state.awaiting = "cancel_contact";
        const q = askText("cancel_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      const q = askText("cancel_id");
      state.pendingQuestion = q;
      return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
    }

    return decideIdle(clean);
  };

  /* ---------- off-topic inside a flow: answer, then return ---------- */
  const backLine = (): string =>
    state.flow === "booking"
      ? `\n\n(Back to your booking: ${state.pendingQuestion ?? "say “continue” to pick up where we left off."})`
      : state.flow === "cancel_lookup"
        ? `\n\n(Back to cancelling: ${state.pendingQuestion ?? askText("cancel_id")})`
        : "";

  const offTopicDecision = async (): Promise<Decision> => {
    const d = decideIdle(clean);
    if (d.kind === "handoff") return d;
    if (d.kind === "tool") {
      // knowledge retrieval, then append the pending question
      return { ...d, action: "retrieve_and_return", backSuffix: backLine() };
    }
    if (intent === "insult_frustration") {
      const offer =
        state.flow === "booking"
          ? "\n\n(Your booking details are saved — say “continue” to keep going, or use Talk to a human anytime.)"
          : "\n\n(You can say “continue” to carry on, or use Talk to a human anytime.)";
      return { kind: "reply", text: d.text + offer, action: "reply" };
    }
    return { kind: "reply", text: d.text + backLine(), action: "reply_and_return" };
  };

  /* ---------- main loop ---------- */
  let terminal: string | null = null;
  let lastTool: { name: string; result: ToolResult; decision: Decision } | null = null;

  const executeHandoff = async (
    reason: string,
    apology: string,
  ): Promise<string> => {
    const t0 = Date.now();
    const args = {
      reason,
      summary: conversationSummary(),
    };
    let result = await callTool("handoff_to_human", args, toolCtx);
    let attempts = 1;
    while (!result.ok && attempts <= retryLimit) {
      attempts += 1;
      result = await callTool("handoff_to_human", args, toolCtx);
    }
    push({
      step: "execute",
      tool: "handoff_to_human",
      action: "call_tool",
      durationMs: Date.now() - t0,
      success: result.ok,
      note: `attempts=${attempts}`,
    });
    push({
      step: "check_result",
      tool: "handoff_to_human",
      durationMs: 0,
      success: result.ok,
    });
    const ticket =
      result.ok && result.data.ticket ? String(result.data.ticket) : null;
    return handoffReply(apology, ticket);
  };

  while (terminal === null) {
    if (iterations >= maxSteps) {
      push({
        step: "choose_action",
        action: "step_cap",
        durationMs: 0,
        success: true,
        note: `cap=${maxSteps}`,
      });
      terminal = await executeHandoff(
        "step_cap_reached",
        "Sorry — we've gone in circles and I don't want to keep you stuck.",
      );
      break;
    }

    // choose
    const tChoose = Date.now();
    let decision: Decision;
    if (lastTool) {
      const consumed = lastTool;
      lastTool = null;
      const handled = await consume(consumed);
      decision = handled ?? (await routeTurn(null));
    } else {
      decision = await routeTurn(null);
    }
    iterations++;
    push({
      step: "choose_action",
      action: decision.action,
      tool: decision.kind === "tool" ? decision.tool : undefined,
      intent,
      durationMs: Date.now() - tChoose,
      success: true,
    });

    if (decision.kind === "reply") {
      terminal = decision.text;
      break;
    }

    if (decision.kind === "handoff") {
      terminal = await executeHandoff(decision.reason, decision.apology);
      break;
    }

    // tool execution with retry-once
    const tExec = Date.now();
    const args = decision.args;
    let result = await callTool(decision.tool, args, toolCtx);
    let attempts = 1;
    let attemptNote = `attempt=1`;
    if (!result.ok) {
      push({
        step: "execute",
        tool: decision.tool,
        action: decision.action,
        durationMs: Date.now() - tExec,
        success: false,
        note: attemptNote,
      });
      while (!result.ok && attempts <= retryLimit) {
        attempts += 1;
        const tRetry = Date.now();
        result = await callTool(decision.tool, args, toolCtx);
        push({
          step: "execute",
          tool: decision.tool,
          action: decision.action,
          durationMs: Date.now() - tRetry,
          success: result.ok,
          note: `attempt=${attempts}`,
        });
      }
    } else {
      push({
        step: "execute",
        tool: decision.tool,
        action: decision.action,
        durationMs: Date.now() - tExec,
        success: true,
        note: attemptNote,
      });
    }

    if (!result.ok) {
      push({
        step: "check_result",
        tool: decision.tool,
        durationMs: 0,
        success: false,
      });
      terminal = await executeHandoff(
        "tool_failed",
        "Sorry — that didn't work on my side, and I don't want to guess. I've passed this to the team.",
      );
      break;
    }

    push({
      step: "check_result",
      tool: decision.tool,
      durationMs: 0,
      success: true,
    });
    lastTool = { name: decision.tool, result, decision };
  }

  /* ---------- helpers used by the loop ---------- */
  async function routeTurn(
    _last: null,
  ): Promise<Decision> {
    if (state.flow === "booking") {
      // booking turn with no pending tool result: check off-topic first
      const { slots, issues } = extractSlots(clean, now);
      const isCommandish =
        START_OVER.test(normalize(clean)) ||
        BARE_CANCEL.test(normalize(clean)) ||
        BACK.test(normalize(clean)) ||
        /\bchange\s+[a-z]+/.test(normalize(clean)) ||
        CONTINUE.test(normalize(clean)) ||
        (state.awaiting === "confirm" && (AFFIRM.test(normalize(clean)) || NEG.test(normalize(clean)))) ||
        (state.awaiting === "alternative" && parseTime(clean) !== null) ||
        Object.keys(slots).length > 0 ||
        issues.length > 0;
      if (!isCommandish) {
        return offTopicDecision();
      }
      return bookingTurn(null);
    }
    if (state.flow === "cancel_lookup") {
      const n = normalize(clean);
      const hasId = /\bBK-[A-Za-z0-9-]+\b/.test(clean);
      const { slots } = extractSlots(clean, now);
      const isCommandish =
        START_OVER.test(n) ||
        BARE_CANCEL.test(n) ||
        BACK.test(n) ||
        (state.awaiting === "cancel_confirm" && (AFFIRM.test(n) || NEG.test(n))) ||
        hasId ||
        Boolean(slots.email || slots.phone) ||
        state.awaiting === "cancel_id" ||
        state.awaiting === "cancel_contact";
      if (!isCommandish) {
        return offTopicDecision();
      }
      return cancelTurn(null);
    }
    return idleTurn();
  }

  async function consume(
    consumed: { name: string; result: ToolResult; decision: Decision },
  ): Promise<Decision | null> {
    const r = consumed.result;
    if (consumed.name === "search_knowledge") {
      if (r.ok && r.data.continue === true) {
        return null; // loop-prone path; the step cap catches it
      }
      if (r.ok && r.data.found && typeof r.data.reply === "string") {
        const dbg = r.data.debug as KnowledgeAnswer["debug"] | null;
        if (dbg) retrieval = dbg;
        let text = r.data.reply as string;
        if (consumed.decision.kind === "tool" && consumed.decision.offerBooking) {
          state.knowledgeOffer = true;
          text += "\n\nWant me to start a booking for you? Just say yes.";
        }
        if (consumed.decision.kind === "tool" && consumed.decision.backSuffix) {
          text += consumed.decision.backSuffix;
        }
        return { kind: "reply", text, action: "retrieve" };
      }
      // not found -> fall back to the intent reply (Phase 1 behavior)
      const d = decideReply({
        currentMessage: clean,
        historyUserMessages: history,
        lastAssistantReply: input.lastAssistant,
      });
      tone = d.tone;
      escalated = d.escalated;
      if (
        intent === "unknown" &&
        trailingSameIntentCount(history, intent) >= assistantConfig.rules.escalateAfter
      ) {
        return {
          kind: "handoff",
          reason: "repeated_unrecognized_messages",
          apology: "I'm sorry — I keep not understanding, and I don't want to keep you stuck.",
          action: "handoff",
        };
      }
      const suffix =
        consumed.decision.kind === "tool" ? (consumed.decision.backSuffix ?? "") : "";
      return { kind: "reply", text: d.text + suffix, action: "reply" };
    }
    if (state.flow === "booking") return bookingTurn(consumed);
    if (state.flow === "cancel_lookup") return cancelTurn(consumed);
    // idle tools other than search_knowledge shouldn't happen
    return null;
  }

  /* ---------- build reply ---------- */
  const outText = terminal ?? "I'm sorry — I couldn't put that together.";
  push({
    step: "build_reply",
    action: "final",
    durationMs: 0,
    success: true,
    note: `len=${outText.length}`,
  });

  state = appendSteps(state, steps);
  state = { ...state, lastReply: outText };

  return {
    text: outText,
    state,
    steps,
    debug: {
      intent,
      confidence,
      matchedPattern,
      tone,
      escalated,
      retrieval,
      iterations,
      rateLimited,
      flow: state.flow,
      awaiting: state.awaiting,
    },
  };
}

// re-export for convenience in tests / provider
export { normalizeState, freshState };
export type { DialogState };
