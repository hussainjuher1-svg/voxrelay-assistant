/**
 * §16.9 — the namespaced persisted state, and the rows that predate it.
 *
 * `conversations.topic_trail` holds one jsonb blob per conversation, and it
 * grew 40 flat keys across many phases. It is now written as six named groups.
 * The risk is not the new shape — it is the OLD rows: a conversation that
 * started before the change must resume with its booking slots intact, or the
 * user is asked for a date they already gave.
 *
 * So both directions are asserted, plus the property that actually matters:
 * encode(decode(x)) == x for every shape we have ever written.
 */
import { describe, expect, it } from "vitest";
import {
  decodeState,
  encodeState,
  freshState,
  normalizeState,
  type DialogState,
} from "@/server/assistant/dialog/state";

/** a state with every group populated, so no group is skipped by accident */
function populated(): DialogState {
  return {
    ...freshState(),
    flow: "booking",
    fields: { service: "video", languages: "English and Bengali" } as DialogState["fields"],
    awaiting: "date",
    lastIntent: "book_interpreter",
    frustrationCount: 1,
    unknownCount: 2,
    lastReply: "What date works for you?",
    repeatLeads: 3,
    correctionApplied: true,
    escalated: false,
    topicStack: ["booking", "languages"],
    replyLocale: "bn",
    pendingConfirm: null,
    lastBookingId: "BK-1234567-1",
    fieldAttempts: { date: 1 },
    askedIndex: 2,
    pendingQuestion: null,
    knowledgeOffer: false,
    languageOffer: null,
    offeredAlternatives: ["Monday", "Tuesday"],
    cancelTarget: null,
    seenTopics: ["booking", "pricing"],
    lastMenu: "topics",
    lastSteps: [{ step: "route", detail: "booking" } as unknown as DialogState["lastSteps"][number]],
    excluded: [{ topic: "pricing", untilTurn: 9 }],
    turn: 7,
    lastOffers: [{ label: "Book", query: "book an interpreter" }],
    lastKnowledge: { query: "pricing", text: "…", turn: 6 },
    continuation: { fileId: "services", index: 1 },
    style: "steps",
    awaitingTerm: false,
    recentAnswers: [{ kind: "knowledge", id: "services#what-a-session-covers", turn: 6 }],
    unansweredUnknowns: 0,
    handoffState: "open",
    handoffTicket: "tkt_9",
    lastGibberishCountedTurn: 4,
    lastActiveAt: "2026-12-08T10:00:00.000Z",
    emergency: true,
    timezone: "Asia/Dhaka",
    lookup: { id: "BK-1234567-1", changeField: "time" },
  };
}

describe("§16.9 — namespaced dialog state", () => {
  it("writes six named groups with schemaVersion first", () => {
    const p = encodeState(populated());
    expect(Object.keys(p)[0]).toBe("schemaVersion");
    for (const g of ["flowState", "knowledgeState", "menuState", "handoffState", "trace"]) {
      expect(p, g).toHaveProperty(g);
    }
    expect(p.schemaVersion).toBe(freshState().version);
  });

  it("loses nothing: every flat key lands in exactly one group", () => {
    const p = encodeState(populated());
    const grouped = new Set(
      Object.values(p)
        .filter((v) => v && typeof v === "object")
        .flatMap((v) => Object.keys(v as object)),
    );
    const flat = Object.keys(populated()).filter((k) => k !== "version");
    for (const k of flat) {
      expect(grouped.has(k), `${k} is in no group`).toBe(true);
    }
    /* and nothing invented */
    for (const k of grouped) {
      expect(flat, `${k} is not a DialogState key`).toContain(k);
    }
  });

  it("round-trips: decode(encode(x)) equals normalize(x)", () => {
    const s = populated();
    expect(decodeState(encodeState(s))).toEqual(normalizeState(s));
  });

  it("still reads a LEGACY flat row — the whole compatibility contract", () => {
    /* exactly what older builds wrote: the flat object, no groups */
    const legacy = normalizeState(populated());
    const decoded = decodeState(legacy);
    expect(decoded.flow).toBe("booking");
    expect(decoded.awaiting).toBe("date");
    expect(decoded.fields.service).toBe("video");
    expect(decoded.lastBookingId).toBe("BK-1234567-1");
    expect(decoded.handoffTicket).toBe("tkt_9");
    expect(decoded.timezone).toBe("Asia/Dhaka");
  });

  it("re-encodes a legacy row on the next write", () => {
    const legacy = normalizeState(populated());
    const rewritten = encodeState(decodeState(legacy));
    expect(rewritten.flowState.awaiting).toBe("date");
    expect(decodeState(rewritten)).toEqual(legacy);
  });

  it("never throws on junk, and never returns a half-built state", () => {
    for (const junk of [null, undefined, 42, "x", [], {}, { schemaVersion: "no" }]) {
      const s = decodeState(junk);
      expect(s).toEqual(freshState());
    }
    /* a namespaced row with one corrupt group still yields a valid state */
    const broken = { schemaVersion: 1, flowState: "not an object", trace: { lastReply: 5 } };
    expect(() => decodeState(broken)).not.toThrow();
    expect(decodeState(broken).version).toBe(freshState().version);
  });
});
