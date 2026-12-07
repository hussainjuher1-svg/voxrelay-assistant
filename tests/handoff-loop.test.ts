/**
 * Phase 3C — sticky-handoff-loop fixes (bug fix only).
 *
 * Replays the spec transcript and asserts each fix:
 *  1. retrieval/intent FIRST — a clear question is answered even after a
 *     handoff was offered; the handoff fires only on unknown + threshold.
 *  2. counters reset after any confidently understood message; threshold = 3
 *     consecutive unknowns.
 *  3. ONE ticket per conversation — repeated unknowns get the short notice,
 *     never a second ticket, never a repeated apology.
 *  4. gibberish gets a friendly nudge (no handoff, no frustration, counts
 *     toward unknown_count at most once every 3 turns).
 *  5. escape from the handoff state ("never mind" / "talk to bot").
 *  7. session state expires after inactivity (stateTtlMinutes).
 */
import { describe, expect, it } from "vitest";
import {
  runDialog,
  freshState,
  normalizeState,
  type DialogDeps,
  type DialogState,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00
const CID = "44444444-4444-4444-8444-444444444444";

/* R9: the nudge is one example, not two options — the registry buttons sit
 * underneath it. The string is pinned here so a copy change is a test change. */
const NUDGE = 'I didn\'t catch that. Try a word or two, like "book".';
const APOLOGY = "I keep not understanding";
const NOTICE = (t: string) =>
  `A person has your chat (ticket ${t}). You can keep asking me things here meanwhile.`;

function session() {
  const handoffs: Array<{ reason: string; summary: string }> = [];
  const deps: DialogDeps = {
    store: new MemoryBookingStore(),
    now: () => NOW,
    handoff: async (a) => {
      handoffs.push(a);
      return `t-${handoffs.length}`;
    },
  };
  let state: DialogState = freshState();
  let history: string[] = [];
  const replies: string[] = [];
  return {
    handoffs,
    replies,
    get state() {
      return state;
    },
    setState(s: DialogState) {
      state = s;
    },
    async send(text: string) {
      const out = await runDialog(
        {
          text,
          historyUser: [...history, text],
          lastAssistant: null,
          state,
          conversationId: CID,
        },
        deps,
      );
      history.push(text);
      state = out.state;
      replies.push(out.text);
      return out;
    },
  };
}

describe("Phase 3C: sticky handoff loop", () => {
  it("spec transcript: understood questions answer; never more than one ticket/apology", async () => {
    const s = session();
    await s.send("I didn't follow");
    await s.send("I didn't follow");
    const r3 = await s.send("what is interpretation");
    expect(r3.text).toContain("Source:"); // fix 1: knowledge answers after unknowns
    expect(s.handoffs).toHaveLength(0); // ...and no handoff fired for it
    await s.send("what ?");
    const r5 = await s.send("hs");
    expect(r5.text).toBe(NUDGE); // fix 4: gibberish nudge, not a handoff
    await s.send("jf");
    await s.send("ej");
    const r8 = await s.send("how to book");
    expect(r8.text).not.toBe(NUDGE); // fix 1: real question gets its normal answer
    expect(r8.text).not.toContain(APOLOGY);
    expect(s.handoffs).toHaveLength(0); // fix 3: zero tickets for this conversation
    expect(s.replies.filter((t) => t.includes(APOLOGY)).length).toBeLessThanOrEqual(1);
    expect(s.replies.filter((t) => t.includes("A person has your chat")).length).toBeLessThanOrEqual(1);
    expect(s.state.frustrationCount).toBe(0);
    expect(s.state.unansweredUnknowns).toBe(0); // reset by the understood "how to book"
  });

  it("fix 3: one ticket per conversation — later unknowns get the short notice only", async () => {
    const s = session();
    await s.send("pardon me");
    await s.send("pardon me");
    const r3 = await s.send("pardon me"); // 3rd consecutive unknown -> handoff
    expect(s.handoffs).toHaveLength(1);
    expect(r3.text).toContain(APOLOGY);
    expect(r3.text).toContain("t-1");
    const r4 = await s.send("pardon me");
    expect(s.handoffs).toHaveLength(1);
    expect(r4.text).toBe(NOTICE("t-1"));
    const r5 = await s.send("pardon me");
    expect(s.handoffs).toHaveLength(1);
    expect(r5.text).toBe(NOTICE("t-1"));
    // the apology is never repeated in a row (or at all)
    expect(s.replies.filter((t) => t.includes(APOLOGY))).toHaveLength(1);
    expect(s.replies.filter((t) => t.includes("A person has your chat")).length).toBeGreaterThanOrEqual(2);
  });

  it("fix 1: a clear question after the handoff is answered normally, no new ticket", async () => {
    const s = session();
    await s.send("pardon me");
    await s.send("pardon me");
    await s.send("pardon me"); // handoff opens
    expect(s.handoffs).toHaveLength(1);
    const q = await s.send("what is interpretation");
    expect(q.text).toContain("Source:");
    expect(s.handoffs).toHaveLength(1); // still exactly one ticket
  });

  it("fix 4: gibberish -> exact nudge, no frustration, counted at most once per 3 turns", async () => {
    const s = session();
    const a = await s.send("hs");
    expect(a.text).toBe(NUDGE);
    expect(s.handoffs).toHaveLength(0);
    const b = await s.send("jf");
    expect(b.text).toBe(NUDGE);
    const c = await s.send("ej");
    expect(c.text).toBe(NUDGE);
    expect(s.handoffs).toHaveLength(0);
    expect(s.state.frustrationCount).toBe(0);
    // only the first gibberish turn counted (the next two are within 3 turns)
    expect(s.state.unknownCount).toBe(1);
    expect(s.state.unansweredUnknowns).toBe(0); // gibberish never feeds the handoff threshold
  });

  it("fix 5: 'never mind' after a handoff marks it user-resumed; a clear question is then answered", async () => {
    const s = session();
    await s.send("pardon me");
    await s.send("pardon me");
    await s.send("pardon me");
    expect(s.state.handoffState).toBe("open");
    await s.send("never mind");
    expect(s.state.handoffState).toBe("user_resumed");
    expect(s.state.frustrationCount).toBe(0);
    const q = await s.send("what is interpretation");
    expect(q.text).toContain("Source:");
    expect(s.handoffs).toHaveLength(1); // no second ticket
  });

  it("fix 5: 'talk to bot' also resumes from the handoff state", async () => {
    const s = session();
    await s.send("pardon me");
    await s.send("pardon me");
    await s.send("pardon me");
    expect(s.state.handoffState).toBe("open");
    await s.send("talk to bot");
    expect(s.state.handoffState).toBe("user_resumed");
    expect(s.handoffs).toHaveLength(1);
  });

  it("fix 7: session state expires after stateTtlMinutes of inactivity", async () => {
    const s = session();
    await s.send("book a Bengali phone interpreter tomorrow at 3pm");
    expect(s.state.flow).toBe("booking");
    // stale: last active 2h ago (> 30 min TTL) -> everything reset
    s.setState(
      normalizeState({
        ...s.state,
        handoffState: "open",
        handoffTicket: "t-9",
        unansweredUnknowns: 3,
        lastActiveAt: new Date(2026, 11, 6, 8, 0, 0).toISOString(),
      }),
    );
    await s.send("hi");
    expect(s.state.flow).toBe("none");
    expect(s.state.handoffState).toBeNull();
    expect(s.state.handoffTicket).toBeNull();
    expect(s.state.unansweredUnknowns).toBe(0);
    // fresh: last active 5 min ago (< TTL) -> preserved
    const s2 = session();
    await s2.send("book a Bengali phone interpreter tomorrow at 3pm");
    s2.setState(
      normalizeState({
        ...s2.state,
        lastActiveAt: new Date(2026, 11, 6, 9, 55, 0).toISOString(),
      }),
    );
    await s2.send("hi");
    expect(s2.state.flow).toBe("booking");
  });
});
