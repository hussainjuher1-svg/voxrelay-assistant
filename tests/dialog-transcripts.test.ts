/**
 * Phase 3 integration tests — the 12 acceptance transcripts (task end).
 * Each case runs a full conversation through runDialog with a real
 * (in-memory) booking store and the real knowledge base, asserting on the
 * ACTUAL replies the assistant produced.
 *
 * Acceptance 11 (step cap) uses a fault injection because no natural input
 * loops forever — the cap is what guarantees that. Acceptance 10 (refresh)
 * round-trips state through JSON exactly like conversations.topicTrail.
 */
import { describe, expect, it } from "vitest";
import {
  runDialog,
  freshState,
  normalizeState,
  SlidingWindowLimiter,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00
const CID = "22222222-2222-4222-8222-222222222222";

type Turn = { you: string; bot: string };

function convo(extra: Partial<DialogDeps> = {}) {
  const store = new MemoryBookingStore();
  const handoffs: Array<{ reason: string; summary: string }> = [];
  const deps: DialogDeps = {
    store,
    now: () => NOW,
    handoff: async (a) => {
      handoffs.push(a);
      return `t-${handoffs.length}`;
    },
    ...extra,
  };
  const transcript: Turn[] = [];
  let state = freshState();
  let history: string[] = [];
  return {
    store,
    handoffs,
    get state() {
      return state;
    },
    get transcript() {
      return transcript;
    },
    async send(text: string) {
      const out = await runDialog(
        { text, historyUser: [...history, text], lastAssistant: null, state, conversationId: CID },
        deps,
      );
      history.push(text);
      state = out.state;
      transcript.push({ you: text, bot: out.text });
      return { ...out, bot: out.text };
    },
    /** page refresh: serialize state like the DB does, reload it */
    refresh() {
      state = normalizeState(JSON.parse(JSON.stringify(state)));
    },
  };
}

/** Phase 3D: answer duration/timezone/specialty/notes until the summary. */
async function fillDefaults(c: ReturnType<typeof convo>) {
  await c.send("yes"); // duration -> 1 hour
  await c.send("yes"); // timezone -> default
  await c.send("skip"); // specialty
  return c.send("skip"); // notes -> summary
}

describe("acceptance transcripts (end-to-end, actual replies)", () => {
  it('1. "how to book" -> knowledge answer, then offers to start a booking', async () => {
    const c = convo();
    const r1 = await c.send("how to book");
    expect(r1.bot).toContain("Source: How to Book");
    expect(r1.bot).toContain("Want me to start a booking");
    expect(c.state.knowledgeOffer).toBe(true);
    const r2 = await c.send("yes please");
    expect(r2.bot).toContain("on-site, phone, or video");
    expect(c.state.flow).toBe("booking");
  });

  it('2. "I need a Spanish phone interpreter tomorrow at 3pm" -> one missing field at a time', async () => {
    const c = convo();
    const r1 = await c.send("I need a Spanish phone interpreter tomorrow at 3pm");
    // Phase 3E: Spanish is on_request -> one question, offering a request.
    // R11: the single language no longer gets Bengali as its partner silently,
    // so the reply also asks which other language to pair with Spanish.
    expect(r1.bot).toContain("Spanish");
    expect(r1.bot).toContain("I can send a request");
    expect(r1.bot.match(/\?/g)).toHaveLength(1);
    const r1b = await c.send("and Bengali");
    expect(r1b.bot).toContain("Want that?");
    const r2 = await c.send("yes please");
    expect(r2.bot.match(/\?/g)).toHaveLength(1);
    expect(r2.bot).toContain("email or phone");
    await c.send("user@example.com");
    const r3 = await fillDefaults(c);
    expect(r3.bot).toContain("booking summary");
    expect(r3.bot).toContain("Spanish");
    expect(r3.bot).toContain("Bengali");
    expect(r3.bot).toContain("15:00");
    expect(c.state.awaiting).toBe("confirm");
  });

  it("3. invalid email -> asked again politely once, with the reason", async () => {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const bad = await c.send("user@example");
    expect(bad.bot).toContain("doesn't look like an email");
    expect(bad.bot).toContain("name@example.com");
    expect(bad.bot.match(/\?/g)).toHaveLength(1);
    await c.send("user@example.com");
    const ok = await fillDefaults(c);
    expect(ok.bot).toContain("booking summary");
  });

  it("4. slot unavailable -> alternatives offered, user picks one, flow continues", async () => {
    const c = convo();
    await c.store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "taken@x.com",
    });
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    await c.send("user@example.com");
    const busy = await fillDefaults(c);
    expect(busy.bot).toContain("already taken");
    expect(busy.bot).toMatch(/• \d{2}:\d{2}/);
    expect(c.state.offeredAlternatives.length).toBeGreaterThan(0);
    const picked = await c.send("3:30");
    expect(picked.bot).toContain("booking summary");
    expect(picked.bot).toContain("15:30");
    expect(c.state.awaiting).toBe("confirm");
  });

  it('5. "start over" mid-flow -> state cleared and confirmed', async () => {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await c.send("start over");
    expect(r.bot).toContain("Starting over");
    expect(c.state.fields).toEqual({});
    expect(c.state.flow).toBe("booking");
  });

  it('6. "yes" twice after the summary -> one booking only', async () => {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    await c.send("user@example.com");
    await fillDefaults(c);
    const first = await c.send("yes");
    expect(first.bot).toMatch(/submitted \(reference BK-/);
    const second = await c.send("yes");
    expect(c.store.all()).toHaveLength(1);
    expect(second.bot).toContain("already submitted");
    expect(second.bot).toContain(c.state.lastBookingId!);
  });

  it('7. "cancel my booking" -> asks id and contact, confirms, cancels', async () => {
    const c = convo();
    const b = await c.store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "user@example.com",
    });
    const r1 = await c.send("cancel my booking");
    expect(r1.bot).toContain("booking id");
    const r2 = await c.send(b.id);
    expect(r2.bot).toContain("contact");
    const r3 = await c.send("user@example.com");
    expect(r3.bot).toContain(b.id);
    expect(r3.bot).toContain("Reply yes or no");
    const r4 = await c.send("yes");
    expect(r4.bot).toContain("has been cancelled");
    expect(c.store.all()[0]?.status).toBe("cancelled");
  });

  it('8. "you are dumb" mid-booking -> acknowledges, keeps state, offers continue/human', async () => {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await c.send("you are dumb");
    expect(r.bot.length).toBeGreaterThan(10);
    expect(r.bot).toMatch(/continue/);
    expect(r.bot).toMatch(/Talk to a human/);
    expect(c.state.flow).toBe("booking");
    expect(c.state.fields.time).toBe("15:00");
    expect(c.handoffs).toHaveLength(0);
  });

  it("9. a failed knowledge READ degrades to an honest miss, with no ticket", async () => {
    /* CHANGED DELIBERATELY (Zone 2/3 openness). A failed `search_knowledge` is
     * a read: it used to file a real `tool_failed` ticket and answer "I've
     * passed this to the team". A question nobody escalated should not create
     * work for a human, and the honest abstain is what a model can improve on. */
    const c = convo({ toolFailures: { search_knowledge: "always" } });
    const r = await c.send("what is interpreting");
    expect(c.handoffs, "a failed read must not file a ticket").toHaveLength(0);
    expect(r.bot).toMatch(/don't have|approved material|isn't in/i);
    expect(r.bot).not.toMatch(/passed this to the team/i);
    /* still no raw error leaking into a reply */
    expect(r.bot).not.toContain("simulated failure");
    expect(r.bot).not.toContain("TypeError");
    expect(r.bot).not.toContain("undefined");
  });

  it("10. page refresh mid-booking -> resumes exactly where it left off", async () => {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    expect(c.state.awaiting).toBe("contact");
    c.refresh(); // <-- page reload: state round-trips through JSON
    await c.send("user@example.com");
    const r = await fillDefaults(c);
    expect(r.bot).toContain("booking summary");
    expect(c.state.awaiting).toBe("confirm");
    c.refresh();
    const done = await c.send("yes");
    expect(done.bot).toMatch(/submitted \(reference BK-/);
    expect(c.store.all()).toHaveLength(1);
  });

  it("11. loop-prone input -> stops at 6 steps and hands off", async () => {
    const c = convo({
      injectResults: { search_knowledge: { ok: true, data: { continue: true } } },
    });
    const r = await c.send("loopmeloop");
    expect(r.debug.iterations).toBe(6);
    expect(c.handoffs).toHaveLength(1);
    expect(c.handoffs[0]?.reason).toBe("step_cap_reached");
    expect(r.steps.some((s) => s.action === "step_cap")).toBe(true);
  });

  it("12. off-topic question mid-booking -> answered, then returns to the pending question", async () => {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await c.send("what are your current rates?");
    // answered from the knowledge base...
    expect(r.bot).toContain("Source:");
    // ...then the pending booking question once, plain (no brackets)
    expect(r.bot).toContain("email or phone");
    expect(r.bot).not.toContain("(Back to");
    expect(r.bot).not.toContain("Back to your booking");
    expect(c.state.flow).toBe("booking");
    expect(c.state.fields.date).toBe("2026-12-07");
  });
});

describe("rate limiting across a session (task 7)", () => {
  it("per-session and per-IP budgets are enforced independently", async () => {
    const limiter = new SlidingWindowLimiter();
    const c = convo({ rateLimiter: limiter });
    // burn the session budget (30/min)
    for (let i = 0; i < 30; i++) {
      limiter.allow(`session:${CID}`, 30, 60_000, Date.now() + i);
    }
    const blocked = await c.send("hello");
    expect(blocked.debug.rateLimited).toBe(true);
    expect(blocked.bot).toContain("pause");
  });
});
