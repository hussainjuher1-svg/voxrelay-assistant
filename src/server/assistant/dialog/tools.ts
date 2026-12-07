/**
 * Tool registry (Phase 3, task 5): one interface — name, zod args schema,
 * execute. All args are validated SERVER-SIDE with zod before execute runs
 * (task 7). No LLM anywhere in this file.
 */
import { z } from "zod";
import type { BookingStore } from "./store";
import { log } from "../../lib/logger";

export type ToolContext = {
  store: BookingStore;
  conversationId?: string;
  /** fault injection for tests: force specific tools to fail */
  failTools?: Record<string, "once" | "always">;
  /** fault/success injection: canned results returned instead of executing */
  injectResults?: Record<string, ToolResult>;
  /** called by handoff_to_human (db insert in production, fake in tests) */
  handoff?: (args: { reason: string; summary: string }) => Promise<string | null>;
  /** the message the user actually typed (coverage is measured against it) */
  currentUserText?: string;
  /** knowledge lookup used by search_knowledge */
  knowledge?: (
    query: string,
    previous: string | null,
    currentUserText?: string,
  ) => { text: string; debug: Record<string, unknown> } | null;
  previousUserText?: string | null;
};

export type ToolResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string };

export type Tool = {
  name: string;
  description: string;
  schema: z.ZodType<Record<string, unknown>>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
};

/* ------------------------------------------------------------------ */
/* schemas                                                             */
/* ------------------------------------------------------------------ */

const contactSchema = z.string().trim().min(3).max(120);

const searchKnowledgeSchema = z.object({
  query: z.string().trim().min(1).max(300),
});

const checkAvailabilitySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().regex(/^\d{2}:\d{2}$/),
  language: z.string().trim().min(2).max(40),
  service: z.enum(["on-site", "phone", "video"]),
});

const createBookingSchema = z.object({
  service: z.enum(["on-site", "phone", "video"]),
  language: z.string().trim().min(2).max(40),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().regex(/^\d{2}:\d{2}$/),
  durationMinutes: z.number().int().positive().max(24 * 60).nullish(),
  contact: contactSchema,
  name: z.string().trim().min(1).max(60).optional(),
  idempotencyKey: z.string().min(4).max(200).optional(),
  setting: z.string().trim().max(40).optional(),
  specialty: z.string().trim().max(80).optional(),
  notes: z.string().trim().max(200).optional(),
  timezone: z.string().trim().max(40).optional(),
  urgent: z.boolean().optional(),
});

const getBookingSchema = z.object({
  id: z.string().trim().min(3).max(60),
  contact: contactSchema,
});

const cancelBookingSchema = getBookingSchema;

const handoffSchema = z.object({
  reason: z.string().trim().min(3).max(200),
  summary: z.string().trim().min(3).max(500),
});

/* ------------------------------------------------------------------ */
/* registry                                                            */
/* ------------------------------------------------------------------ */

async function run(
  ctx: ToolContext,
  name: string,
  fn: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const mode = ctx.failTools?.[name];
  if (mode === "always") {
    return { ok: false, error: `simulated failure of ${name}` };
  }
  if (mode === "once") {
    let set = onceFailures.get(ctx);
    if (!set) {
      set = new Set();
      onceFailures.set(ctx, set);
    }
    if (!set.has(name)) {
      set.add(name);
      return { ok: false, error: `simulated failure of ${name}` };
    }
  }
  /* R1-FIX: a failed write is logged with the tool name so a chat that could
   * not save something is visible in the server log, not only in the reply. */
  try {
    return await fn();
  } catch (err) {
    log("tool.failed", {
      tool: name,
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    });
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
const onceFailures = new WeakMap<object, Set<string>>();

export function resetToolFailureCache(): void {
  /* per-context failure state lives with the context; nothing global to clear */
}

export const tools: Tool[] = [
  {
    name: "search_knowledge",
    description: "Search the local knowledge base for a phrase.",
    schema: searchKnowledgeSchema,
    async execute(args, ctx) {
      return run(ctx, "search_knowledge", async () => {
        const query = String(args.query);
        const answer = ctx.knowledge
          ? ctx.knowledge(query, ctx.previousUserText ?? null, ctx.currentUserText)
          : null;
        return {
          ok: true,
          data: {
            found: answer !== null,
            reply: answer ? answer.text : null,
            debug: answer ? answer.debug : null,
          },
        };
      });
    },
  },
  {
    name: "check_availability",
    description: "Check whether a date/time slot can be booked.",
    schema: checkAvailabilitySchema,
    async execute(args, ctx) {
      return run(ctx, "check_availability", async () => {
        const result = await ctx.store.checkAvailability({
          date: String(args.date),
          time: String(args.time),
          language: String(args.language),
          service: String(args.service),
        });
        return { ok: true, data: { ...result } };
      });
    },
  },
  {
    name: "create_booking",
    description: "Create a booking after an explicit confirmation.",
    schema: createBookingSchema,
    async execute(args, ctx) {
      return run(ctx, "create_booking", async () => {
        const booking = await ctx.store.create({
          service: String(args.service),
          language: String(args.language),
          date: String(args.date),
          time: String(args.time),
          durationMinutes:
            typeof args.durationMinutes === "number" ? args.durationMinutes : null,
          contact: String(args.contact),
          name: typeof args.name === "string" ? args.name : undefined,
          conversationId: ctx.conversationId,
          idempotencyKey:
            typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
          setting: typeof args.setting === "string" ? args.setting : undefined,
          specialty:
            typeof args.specialty === "string" ? args.specialty : undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
          timezone: typeof args.timezone === "string" ? args.timezone : undefined,
          urgent: args.urgent === true,
        });
        return { ok: true, data: { id: booking.id, booking } };
      });
    },
  },
  {
    name: "get_booking",
    description: "Look up a booking by id + contact (both required).",
    schema: getBookingSchema,
    async execute(args, ctx) {
      return run(ctx, "get_booking", async () => {
        const booking = await ctx.store.get(String(args.id), String(args.contact));
        return { ok: true, data: { found: booking !== null, booking } };
      });
    },
  },
  {
    name: "cancel_booking",
    description: "Cancel a booking by id + contact (both required).",
    schema: cancelBookingSchema,
    async execute(args, ctx) {
      return run(ctx, "cancel_booking", async () => {
        const booking = await ctx.store.cancel(String(args.id), String(args.contact));
        return { ok: true, data: { cancelled: booking !== null, booking } };
      });
    },
  },
  {
    name: "handoff_to_human",
    description: "Raise a handoff ticket with a conversation summary.",
    schema: handoffSchema,
    async execute(args, ctx) {
      return run(ctx, "handoff_to_human", async () => {
        const ticket = ctx.handoff
          ? await ctx.handoff({
              reason: String(args.reason),
              summary: String(args.summary),
            })
          : null;
        return { ok: true, data: { ticket } };
      });
    },
  },
];

const byName = new Map(tools.map((t) => [t.name, t]));

export function getTool(name: string): Tool | undefined {
  return byName.get(name);
}

/**
 * Validate args against the tool's zod schema, then execute.
 * Returns {ok:false} on validation failure — never throws to the caller.
 */
export async function callTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const injected = ctx.injectResults?.[name];
  if (injected) return injected;
  const tool = getTool(name);
  if (!tool) return { ok: false, error: `unknown tool: ${name}` };
  const parsed = tool.schema.safeParse(rawArgs);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      error: `${name}: ${first ? `${first.path.join(".")} ${first.message}` : "invalid arguments"}`,
    };
  }
  try {
    return await tool.execute(parsed.data as Record<string, unknown>, ctx);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `${name}: ${message}` };
  }
}
