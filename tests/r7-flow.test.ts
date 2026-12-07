/**
 * R7 A2-A5 — the flow bugs from the live chat (evals/golden/log-004.jsonl).
 *
 * A2 service-type slot from data: every way a person names a service answers
 *    the service question.
 * A3 corrections during a flow: "i mean X" re-fills the pending slot and is
 *    never sent to the terminology lookup.
 * A4 flow survival: complaints, filler and "no one" never end or freeze the
 *    booking; the question comes back in different words.
 * A5 "what is" with no term asks for the term.
 *
 * The transcripts these encode were pasted into docs/agent-upgrade/r7-report.md.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { freshState, runDialog, type DialogState } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { extractSlots } from "@/server/assistant/dialog/slots";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";

const NOW = new Date("2026-12-05T10:00:00");
const CID = "77777777-7777-4777-8777-777777777777";

function harness() {
  const store = new MemoryBookingStore();
  const deps = {
    store,
    now: () => NOW,
    rateLimiter: { allow: () => true },
    knowledge: (q: string, prev?: string) => {
      const a = knowledgeReply(q, prev);
      return a ? { text: a.text, debug: a.debug } : null;
    },
    handoff: async () => "TKT-1",
  } as never;
  const log: Array<{ user: string; reply: string; state: DialogState; actions: string[] }> = [];
  const send = async (user: string, state: DialogState, last = "") => {
    const out = await runDialog(
      { text: user, historyUser: [user], lastAssistant: last, state, conversationId: CID },
      deps,
    );
    const reply = (out as { text?: string }).text ?? "";
    log.push({
      user,
      reply,
      state: out.state,
      actions: ((out as { steps?: Array<{ action?: string }> }).steps ?? [])
        .map((s) => s.action)
        .filter((a): a is string => Boolean(a)),
    });
    return { reply, state: out.state };
  };
  return { store, deps, send, log };
}

/* ------------------------------------------------------------------ */
/* A2 — the service-type slot, from data                               */
/* ------------------------------------------------------------------ */

const SERVICE_WORDS: Array<[string, string]> = [
  ["on site", "on-site"],
  ["onsite", "on-site"],
  ["on-site", "on-site"],
  ["in person", "on-site"],
  ["face to face", "on-site"],
  ["site", "on-site"],
  ["at the clinic", "on-site"],
  ["phone", "phone"],
  ["call", "phone"],
  ["telephone", "phone"],
  ["over the phone", "phone"],
  ["video", "video"],
  ["zoom", "video"],
  ["online", "video"],
  ["remote", "video"],
  ["microsoft teams", "video"],
];

describe("R7 A2 — service aliases live in a data file", () => {
  for (const [word, want] of SERVICE_WORDS) {
    it(`"${word}" is ${want}`, () => {
      const { slots } = extractSlots(`i need ${word}`, NOW, { expectsLanguage: false });
      expect(slots.service).toBe(want);
    });
  }

  it("while the service question is pending, the alias alone answers it", async () => {
    const h = harness();
    const a = await h.send("i need to book", freshState());
    expect(a.reply).toMatch(/on-site, phone, or video/i);
    for (const [word, want] of SERVICE_WORDS.slice(0, 8)) {
      const b = await h.send(word, a.state, a.reply);
      expect(b.state.fields.service, word).toBe(want);
      expect(b.reply, word).toMatch(/Which two languages/i);
    }
  });

  it("\"clinic\" fills both the service and the setting", () => {
    const { slots } = extractSlots("at the clinic", NOW, { expectsLanguage: false });
    expect(slots.service).toBe("on-site");
    expect(slots.setting).toBe("clinic");
  });
});

/* ------------------------------------------------------------------ */
/* A3 — corrections during a flow                                      */
/* ------------------------------------------------------------------ */

describe("R7 A3 — \"i mean X\" while a slot is pending", () => {
  it("fills the slot and never reaches the terminology lookup", async () => {
    const h = harness();
    const a = await h.send("i need to book", freshState());
    const b = await h.send("i mean i need on site", a.state, a.reply);
    expect(b.state.fields.service).toBe("on-site");
    expect(b.reply).toMatch(/Which two languages/i);
    expect(b.reply).not.toMatch(/isn't in the approved material|missing term/i);
    /* no definition_lookup step ran */
    expect(h.log.at(-1)!.actions).not.toContain("definition_lookup");
  });

  it('a real "what does X mean" mid-flow is still a question', async () => {
    const h = harness();
    const a = await h.send("i need to book", freshState());
    const b = await h.send("what does consecutive mean", a.state, a.reply);
    expect(b.reply).toMatch(/consecutive/i);
    /* the flow is still there: the service question comes back after the answer */
    expect(b.reply).toMatch(/on-site, phone, or video/i);
    expect(b.state.fields.service).toBeUndefined();
    expect(b.state.flow).toBe("booking");
  });
});

/* ------------------------------------------------------------------ */
/* A4 — flow survival                                                  */
/* ------------------------------------------------------------------ */

describe("R7 A4 — complaints and filler never end the booking", () => {
  const NOISE = ["what the hell", "no one", "ok", "hmm", "this is useless", "???"];

  for (const noise of NOISE) {
    it(`"${noise}" keeps the flow on the service question`, async () => {
      const h = harness();
      const a = await h.send("i need to book", freshState());
      const b = await h.send(noise, a.state, a.reply);
      expect(b.state.flow).toBe("booking");
      expect(b.state.awaiting, noise).toBe("service");
      /* the service question, in some wording — never a bare "Still on this one" */
      expect(b.reply, noise).toMatch(/on-site|phone|video|Which two languages/i);
      expect(b.reply).not.toMatch(/^Still on this one:/);
      const c = await h.send("on site", b.state, b.reply);
      expect(c.state.fields.service).toBe("on-site");
    });
  }

  it("the whole log-004 shape survives to a filled slot", async () => {
    const h = harness();
    let state = freshState();
    let last = "";
    for (const t of ["i need to book", "on site", "i mean i need on site", "what the hell", "no one", "i need to book", "site"]) {
      const r = await h.send(t, state, last);
      state = r.state;
      last = r.reply;
    }
    expect(state.fields.service).toBe("on-site");
    expect(state.awaiting).toBe("language");
  });

  it("only cancel / start over / completion ends the flow", async () => {
    const h = harness();
    const a = await h.send("i need to book", freshState());
    const cancel = await h.send("cancel", a.state, a.reply);
    expect(cancel.state.flow).toBe("none");
    expect(cancel.reply).toMatch(/cancelled|canceled|nothing was booked/i);
  });
});

/* ------------------------------------------------------------------ */
/* A5 — "what is" with no term                                         */
/* ------------------------------------------------------------------ */

describe("R7 A5 — a definition request with no term", () => {
  for (const t of ["what is", "explain", "define", "what is?"]) {
    it(`"${t}" asks for the term, with an example`, async () => {
      const h = harness();
      const r = await h.send(t, freshState());
      expect(r.reply).toMatch(/tell me the term/i);
      expect(r.reply).toMatch(/consecutive|fever/);
      expect(r.reply).not.toMatch(/Talk to a human/);
      expect(h.log.at(-1)!.actions).not.toContain("missing_term");
      expect(r.reply).not.toMatch(/as an interpreting language/i);
    });
  }

  it("mid-flow it asks for the term and puts the question back", async () => {
    const h = harness();
    const a = await h.send("i need to book", freshState());
    const b = await h.send("what is", a.state, a.reply);
    expect(b.reply).toMatch(/tell me the term/i);
    /* composeInterruption keeps one question per turn: mid-flow the pending
     * question is the one that has to survive, so "What is what?" gives way and
     * the sentence that names the example is kept. */
    expect(b.reply).toMatch(/on-site, phone, or video/i);
    expect(b.state.flow).toBe("booking");
  });
});
