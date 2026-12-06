/**
 * Phase 3 unit tests — tool registry validation + local booking store
 * (tasks 5 and 7: one interface, zod server-side validation, id+contact
 * required for lookups, idempotent creation).
 */
import { describe, expect, it } from "vitest";
import {
  callTool,
  getTool,
  tools,
  resetToolFailureCache,
  type ToolContext,
} from "../src/server/assistant/dialog/tools";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

function ctx(store = new MemoryBookingStore(), extra: Partial<ToolContext> = {}): ToolContext {
  return { store, ...extra };
}

describe("tool interface (task 5)", () => {
  it("exposes exactly the six required tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_booking",
      "check_availability",
      "create_booking",
      "get_booking",
      "handoff_to_human",
      "search_knowledge",
    ]);
  });

  it("every tool has a zod schema and execute()", () => {
    for (const t of tools) {
      expect(typeof t.execute).toBe("function");
      expect(typeof t.schema.safeParse).toBe("function");
      expect(t.description.length).toBeGreaterThan(5);
    }
  });
});

describe("server-side arg validation (task 7)", () => {
  it("rejects bad dates and times", async () => {
    const res = await callTool(
      "check_availability",
      { date: "tomorrow", time: "3pm", language: "Bengali", service: "phone" },
      ctx(),
    );
    expect(res.ok).toBe(false);
  });

  it("rejects a service outside the enum", async () => {
    const res = await callTool(
      "create_booking",
      {
        service: "telepathy",
        language: "Bengali",
        date: "2026-12-07",
        time: "15:00",
        contact: "a@b.com",
      },
      ctx(),
    );
    expect(res.ok).toBe(false);
  });

  it("get_booking and cancel_booking REQUIRE id + contact", async () => {
    const noContact = await callTool("get_booking", { id: "BK-1" }, ctx());
    expect(noContact.ok).toBe(false);
    const noId = await callTool("cancel_booking", { contact: "a@b.com" }, ctx());
    expect(noId.ok).toBe(false);
    const empty = await callTool("get_booking", {}, ctx());
    expect(empty.ok).toBe(false);
  });

  it("validation failures never throw and never leak a stack", async () => {
    const res = await callTool("create_booking", { junk: true }, ctx());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("create_booking");
      expect(res.error).not.toContain("at Object");
    }
  });

  it("unknown tool name fails cleanly", async () => {
    const res = await callTool("drop_database", {}, ctx());
    expect(res.ok).toBe(false);
  });

  it("handoff_to_human enforces reason + summary", async () => {
    expect((await callTool("handoff_to_human", { reason: "x" }, ctx())).ok).toBe(false);
    expect(
      (
        await callTool(
          "handoff_to_human",
          { reason: "tool_failed", summary: "flow=booking" },
          ctx(),
        )
      ).ok,
    ).toBe(true);
  });
});

describe("booking store (JSON-file store behind an interface)", () => {
  it("create -> get -> cancel roundtrip (id + contact)", async () => {
    const store = new MemoryBookingStore();
    const b = await store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "user@example.com",
    });
    expect(b.id).toMatch(/^BK-/);
    expect((await store.get(b.id, "user@example.com"))?.id).toBe(b.id);
    // wrong contact -> not found (contact is part of the credential)
    expect(await store.get(b.id, "someone@else.com")).toBeNull();
    const cancelled = await store.cancel(b.id, "user@example.com");
    expect(cancelled?.status).toBe("cancelled");
    expect((await store.get(b.id, "user@example.com"))?.status).toBe("cancelled");
    // cancelling twice -> null
    expect(await store.cancel(b.id, "user@example.com")).toBeNull();
  });

  it("idempotencyKey returns the same booking on double create", async () => {
    const store = new MemoryBookingStore();
    const args = {
      service: "video",
      language: "English",
      date: "2026-12-08",
      time: "10:00",
      contact: "a@b.com",
      idempotencyKey: "conv-1|2026-12-08|10:00",
    };
    const a = await store.create(args);
    const b = await store.create(args);
    expect(b.id).toBe(a.id);
    expect(store.all()).toHaveLength(1);
  });

  it("check_availability: collision + alternatives in the same slot window", async () => {
    const store = new MemoryBookingStore();
    await store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "x@y.com",
    });
    const busy = await store.checkAvailability({
      date: "2026-12-07",
      time: "15:00",
      language: "English",
      service: "phone",
    });
    expect(busy.available).toBe(false);
    expect(busy.alternatives.length).toBeGreaterThan(0);
    expect(busy.alternatives).toContain("15:30");
    expect(busy.alternatives).not.toContain("15:00");
    const free = await store.checkAvailability({
      date: "2026-12-07",
      time: "18:00",
      language: "English",
      service: "phone",
    });
    expect(free.available).toBe(true);
    // cancelled bookings free the slot
    const b = (store.all()[0]!);
    await store.cancel(b.id, "x@y.com");
    expect(
      (
        await store.checkAvailability({
          date: "2026-12-07",
          time: "15:00",
          language: "English",
          service: "phone",
        })
      ).available,
    ).toBe(true);
  });

  it("get via tool requires matching contact even when id exists", async () => {
    const store = new MemoryBookingStore();
    const b = await store.create({
      service: "phone",
      language: "Arabic",
      date: "2026-12-09",
      time: "11:00",
      contact: "real@x.com",
    });
    const wrong = await callTool(
      "get_booking",
      { id: b.id, contact: "fake@x.com" },
      ctx(store),
    );
    expect(wrong.ok && wrong.data.found).toBe(false);
    const right = await callTool(
      "get_booking",
      { id: b.id, contact: "real@x.com" },
      ctx(store),
    );
    expect(right.ok && right.data.found).toBe(true);
  });
});

describe("failure injection + retry support", () => {
  it("failTools 'once' fails the first call and succeeds on retry", async () => {
    resetToolFailureCache();
    const store = new MemoryBookingStore();
    const c = ctx(store, { failTools: { check_availability: "once" } });
    const first = await callTool(
      "check_availability",
      { date: "2026-12-07", time: "15:00", language: "Bengali", service: "phone" },
      c,
    );
    expect(first.ok).toBe(false);
    const second = await callTool(
      "check_availability",
      { date: "2026-12-07", time: "15:00", language: "Bengali", service: "phone" },
      c,
    );
    expect(second.ok).toBe(true);
  });

  it("failTools 'always' keeps failing", async () => {
    const c = ctx(new MemoryBookingStore(), { failTools: { search_knowledge: "always" } });
    const a = await callTool("search_knowledge", { query: "x" }, c);
    const b = await callTool("search_knowledge", { query: "x" }, c);
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(false);
  });

  it("injectResults returns a canned result (loop/fault harness)", async () => {
    const c = ctx(new MemoryBookingStore(), {
      injectResults: { search_knowledge: { ok: true, data: { continue: true } } },
    });
    const r = await callTool("search_knowledge", { query: "asdfgh" }, c);
    expect(r.ok && r.data.continue).toBe(true);
  });

  it("search_knowledge wraps the knowledge lookup", async () => {
    const c = ctx(new MemoryBookingStore(), {
      knowledge: () => ({ text: "answer\n\nSource: X", debug: { tier: "high" } }),
    });
    const r = await callTool("search_knowledge", { query: "what is interpreting" }, c);
    expect(r.ok && r.data.found).toBe(true);
    expect(r.ok && r.data.reply).toContain("Source: X");
  });

  it("handoff tool calls the injected sink with reason + summary", async () => {
    const seen: { val: { reason: string; summary: string } | null } = { val: null };
    const c = ctx(new MemoryBookingStore(), {
      handoff: async (args) => {
        seen.val = args;
        return "ticket-1";
      },
    });
    const r = await callTool(
      "handoff_to_human",
      { reason: "tool_failed", summary: "flow=booking; fields: Service: phone" },
      c,
    );
    expect(r.ok && r.data.ticket).toBe("ticket-1");
    expect(seen.val?.reason).toBe("tool_failed");
    expect(seen.val?.summary).toContain("flow=booking");
  });
});
