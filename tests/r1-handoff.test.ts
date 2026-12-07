/**
 * R1 — when a ticket is allowed to exist (task 4).
 *
 * The rule the product asked for: a ticket is created when the user accepts or
 * asks for a human, when the conversation has produced three consecutive
 * messages nobody understood, or when an emergency phrase appears — and never
 * more than one ticket per conversation.
 *
 * The ten-gibberish case is deliberately written as an UPPER BOUND (≤ 1) and
 * pinned to the Phase 3C behaviour that already ships: gibberish gets one
 * friendly nudge and does not file a ticket, while three genuinely unclear
 * messages do.
 */
import { describe, expect, it } from "vitest";
import {
  freshState,
  runDialog,
  type DialogDeps,
  type DialogState,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";
import { detectEmergency } from "../src/server/assistant/dialog/emergency";

const NOW = new Date(2026, 11, 6, 10, 0, 0);
const CID = "55555555-5555-4555-8555-555555555555";
/* R9: the nudge is one example, not two options — the registry buttons sit
 * underneath it. The string is pinned here so a copy change is a test change. */
const NUDGE = 'I didn\'t catch that. Try a word or two, like "book".';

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
      history = [...history, text];
      state = out.state;
      replies.push(out.text);
      return out;
    },
  };
}

describe("R1.4 — ticket rules", () => {
  it("ten gibberish messages: at most ONE ticket, ONE nudge, ONE escalation", async () => {
    const s = session();
    const gibberish = ["hs", "jf", "ej", "asdkjh", "qwe", "zzzz", "hmm hm", "aa", "bb", "cc"];
    for (const text of gibberish) await s.send(text);

    expect(s.handoffs.length).toBeLessThanOrEqual(1);
    expect(s.replies.filter((t) => t.includes("I keep not understanding")).length).toBeLessThanOrEqual(1);
    expect(s.replies.filter((t) => t.includes("A person has your chat")).length).toBeLessThanOrEqual(1);
    // one nudge repeated, not ten different dead ends
    expect(new Set(s.replies.filter((t) => t === NUDGE)).size).toBeLessThanOrEqual(1);
    // and the Phase 3C behaviour that ships today: no ticket from gibberish
    expect(s.handoffs).toHaveLength(0);
  });

  it("three consecutive unclear messages file exactly one ticket", async () => {
    const s = session();
    await s.send("pardon me");
    await s.send("pardon me");
    expect(s.handoffs).toHaveLength(0);
    const third = await s.send("pardon me");
    expect(s.handoffs).toHaveLength(1);
    expect(s.handoffs[0]?.reason).toBe("repeated_unrecognized_messages");
    expect(third.text).toContain("t-1");

    // a fourth unclear message does NOT file another
    const fourth = await s.send("pardon me");
    expect(s.handoffs).toHaveLength(1);
    expect(fourth.text).toContain("t-1");
  });

  it("asking for a human points at the one control that files a ticket", async () => {
    /* Phase 3E behaviour, kept: the chat reply sends you to the Talk to a human
     * button (which calls POST /api/handoff — that is the ticket-creating
     * action, covered in r1-bookings-db.test.ts). The text answer must not
     * claim a ticket exists when none was filed. */
    const s = session();
    const out = await s.send("can i speak to a human please");
    expect(out.text).toMatch(/talk to a human/i);
    expect(s.handoffs).toHaveLength(0);
    expect(s.state.handoffState ?? "none").toBe("none");
  });

  it("an emergency phrase files one ticket and says to call 999", async () => {
    const s = session();
    const out = await s.send("my father has chest pain and cannot breathe");
    expect(out.text).toContain("999");
    expect(out.text.toLowerCase()).toContain("emergency");
    expect(s.handoffs).toHaveLength(1);
    expect(s.handoffs[0]?.reason).toMatch(/^emergency:/);

    const again = await s.send("he is still not breathing");
    expect(s.handoffs).toHaveLength(1); // never a second ticket
    expect(again.text).toContain("999");
  });

  it("emergency detection is narrow — 'is this an emergency service?' is not one", () => {
    // both phrases are in that sentence; either match is an emergency
    expect(detectEmergency("my father has chest pain and cannot breathe")?.id).toMatch(
      /^(chest_pain|breathing)$/,
    );
    expect(detectEmergency("she is bleeding heavily")?.id).toBe("bleeding");
    expect(detectEmergency("I took too many pills")?.id).toBe("overdose");
    expect(detectEmergency("I want to die")?.id).toBe("self_harm");
    expect(detectEmergency("is this an emergency service?")).toBeNull();
    expect(detectEmergency("i feel sick")).toBeNull();
    expect(detectEmergency("do you have an interpreter for chest pain clinics")).toBeNull();
  });

  it("a normal question still gets answered after a ticket opened", async () => {
    const s = session();
    await s.send("pardon me");
    await s.send("pardon me");
    await s.send("pardon me");
    expect(s.handoffs).toHaveLength(1);
    const q = await s.send("what is interpretation");
    expect(q.text).toContain("Source:");
    expect(s.handoffs).toHaveLength(1);
  });
});
