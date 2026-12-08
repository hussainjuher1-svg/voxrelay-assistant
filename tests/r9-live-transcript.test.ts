/**
 * The live transcript, replayed turn by turn.
 *
 * A real session went like this, and every one of the middle two turns failed:
 *
 *   1. "What languages do you support?"                        → answered
 *   2. "i need spanish and english"                            → "Sorry, I keep missing this…"
 *   3. "just do that and i need that very much"                → "Did you mean nothing yet or no?"
 *   4. "is the interpreter are certified and qualified…"       → "Great — I can set that up."
 *                                                                 + the setting question again
 *
 * Turn 2 is now a lookup in `data/languages.yaml`; turn 3 is a yes to the offer
 * turn 2 made; turn 4 is a question about the service, answered from the
 * approved material *or* honestly declined — never converted into a booking
 * slot. Turn 4 is asserted as "answered from a source OR honest miss", because
 * the approved material contains no statement about certification: inventing one
 * is exactly what this project forbids. When a human adds that entry, the test
 * tightens to require the source.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { freshState, runDialog } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";
import { prepareQuery } from "@/server/assistant/knowledge/embeddings";
import type { DialogState } from "@/server/assistant/dialog/state";

const SCRIPT = [
  "What languages do you support?",
  "i need spanish and english",
  "just do that and i need that very much",
  "is the interpreter are certified and qualified for interpretation",
];

type Turn = { reply: string; state: DialogState };

async function play(script: string[]): Promise<Turn[]> {
  const deps = {
    store: new MemoryBookingStore(),
    rateLimiter: { allow: () => true },
    knowledge: (q: string, prev?: string) => {
      const a = knowledgeReply(q, prev);
      return a ? { text: a.text, debug: a.debug } : null;
    },
    handoff: async () => "TKT-LIVE",
  } as never;
  let state = freshState();
  const history: string[] = [];
  let last: string | null = null;
  const turns: Turn[] = [];
  for (const text of script) {
    await prepareQuery(text);
    history.push(text);
    const r = await runDialog(
      {
        text,
        historyUser: history,
        lastAssistant: last,
        state,
        conversationId: "60000000-0000-4000-8000-000000000001",
      } as never,
      deps,
    );
    state = (r as { state: DialogState }).state;
    last = (r as { text?: string }).text ?? null;
    turns.push({ reply: last ?? "", state });
  }
  return turns;
}

describe("R9 — the live transcript", () => {
  it("answers all four turns, and the two that used to fail no longer do", async () => {
    const turns = await play(SCRIPT);

    /* 1 — the language list comes from the registry, not from a guess */
    expect(turns[0]!.reply).toMatch(/English/);
    expect(turns[0]!.reply).not.toMatch(/didn't follow|keep missing/i);

    /* 2 — "i need spanish and english" is a lookup: one is confirmed, the other
     *     is a request, and the reply asks before starting a booking */
    expect(turns[1]!.reply).not.toMatch(/keep missing|didn't follow/i);
    expect(turns[1]!.reply).toMatch(/Spanish/i);
    expect(turns[1]!.reply).toMatch(/confirmed/i);
    expect(turns[1]!.reply).toMatch(/\?/);
    expect(turns[1]!.state.fields.language).toMatch(/Spanish/i);

    /* 3 — "just do that and i need that very much" is a yes, and the booking
     *     starts with the languages already filled in */
    expect(turns[2]!.reply).not.toMatch(/Did you mean/i);
    expect(turns[2]!.state.flow).toBe("booking");
    expect(turns[2]!.reply).toMatch(/on-site, phone, or video/i);
    expect(turns[2]!.state.fields.language).toMatch(/Spanish/i);

    /* 4 — a service question mid-booking is answered or declined, never turned
     *     into a slot. "Great — I can set that up." + the same question is the
     *     failure this asserts against. */
    const turn4 = turns[3]!.reply;
    expect(turn4).not.toMatch(/Great — I can set that up/i);
    const answered = /\n\nSource: /.test(turn4);
    const declinedHonestly = /I don't have that information/i.test(turn4);
    expect({ answered, declinedHonestly }).toMatchObject(
      answered ? { answered: true } : { declinedHonestly: true },
    );
    /* and the booking is still alive */
    expect(turns[3]!.state.flow).toBe("booking");
  });

  /* R10: French. The registry has had a French row all along (`on_request`),
   * but a single language named on its own ("french") was treated as noise —
   * the reply was "I didn't catch that. Try a word or two, like \"book\"." —
   * and mid-conversation it was dropped, or silently paired with Bengali.
   * These three transcripts are the ones that failed. */
  it("answers French at turn 1, with no other turn before it", async () => {
    const turns = await play(["french"]);
    const reply = turns[0]!.reply;
    expect(reply).not.toMatch(/didn't catch that|didn't follow|keep missing/i);
    /* the status comes from data/languages.yaml: French is on_request */
    expect(reply).toMatch(/French/);
    expect(reply).toMatch(/confirmed yet|I can send a request/i);
    /* and it asks for the other half of the pair instead of inventing one */
    expect(reply).toMatch(/Which other language should I pair with French/i);
    expect(turns[0]!.state.fields.language).toBe("French");
  });

  it("answers French mid-conversation, after an FAQ turn", async () => {
    const turns = await play(["what is your cancellation policy", "i need french"]);
    /* turn 1 is the FAQ answer and must stay an answer */
    expect(turns[0]!.reply).toMatch(/cancellation/i);
    const reply = turns[1]!.reply;
    expect(reply).not.toMatch(/didn't catch that|didn't follow|keep missing/i);
    expect(reply).toMatch(/French/);
    expect(reply).toMatch(/Which other language should I pair with French/i);
    expect(turns[1]!.state.fields.language).toBe("French");
  });

  it("keeps a French request alive inside a booking flow", async () => {
    /* The flow has optional questions (timezone, specialty, notes), so the tail
     * is driven until the request is submitted — the point is that a bare
     * "french" mid-booking is understood, kept, and never ends the flow. */
    /* R11: "french" on its own asks for the partner instead of writing the
     * default ("Bengali") into the request, so the script answers it. */
    const turns = await play([
      "i need to book",
      "french",
      "english",
      "yes",
      "video",
      "tomorrow at 3pm",
      "someone@example.com",
    ]);
    expect(turns[1]!.reply).toMatch(/French/);
    expect(turns[1]!.reply).not.toMatch(/didn't catch that|didn't follow/i);
    expect(turns[1]!.reply).toMatch(/Which other language should I pair with French/i);
    expect(turns[1]!.state.flow).toBe("booking");
    /* `state` is the same object across turns, so the earlier turns are read
     * through the reply text; the pair itself is asserted on the last turn. */
    expect(turns[2]!.reply).toMatch(/French and English|French to English|I can send a request/i);
    expect(turns[3]!.reply).toMatch(/on-site, phone, or video/i);
    const last = turns[turns.length - 1]!;
    expect(last.reply).not.toMatch(/didn't catch that|didn't follow/i);
    expect(last.state.fields.language).toBe("French to English");
    expect(last.state.fields.setting).toBe("video");
    expect(last.state.fields.date).toBeTruthy();
    expect(last.state.flow).toBe("booking");
  });

  it("completes the pair when the second language arrives on the next turn", async () => {
    const turns = await play(["french", "english"]);
    expect(turns[1]!.reply).toMatch(/English is confirmed/i);
    expect(turns[1]!.reply).toMatch(/French/);
    expect(turns[1]!.state.fields.language).toBe("French and English");
  });

  /* ---------------------------------------------------------------- R11 ---
   * Four bugs from manual QA, each pinned by the turn it failed on. */
  it("R11: a cold-start language switch answers from the registry instead of \"I didn't follow\"", async () => {
    const turns = await play(["what about spanish"]);
    const reply = turns[0]!.reply;
    expect(reply).not.toMatch(/didn't follow|didn't catch|missing (?:a )?term/i);
    expect(reply).toMatch(/Spanish/i);
    expect(reply).toMatch(/request|confirmed/i);
    expect(turns[0]!.state.fields.language).toBe("Spanish");
  });

  it("R11: a mid-conversation correction replaces the language, it does not add one", async () => {
    const turns = await play(["i need french", "i mean japanese"]);
    const last = turns[turns.length - 1]!;
    expect(last.reply).not.toMatch(/didn't follow|didn't catch/i);
    expect(last.state.fields.language).toBe("Japanese (日本語)");
    expect(last.state.fields.language).not.toMatch(/French/);
    expect(last.reply).not.toMatch(/French/);
  });

  it("R11: a single language inside a booking is never paired with Bengali silently", async () => {
    const turns = await play(["i need to book", "french"]);
    const ask = turns[1]!;
    expect(ask.state.flow).toBe("booking");
    expect(ask.reply).toMatch(/Which other language should I pair with French/i);
    expect(ask.reply).not.toMatch(/French and Bengali/i);
    expect(ask.state.fields.language).toBe("French");
    const completed = await play(["i need to book", "french", "english"]);
    const last = completed[completed.length - 1]!;
    expect(last.state.fields.language).toBe("French to English");
    expect(last.reply).not.toMatch(/Bengali/i);
  });

  it("R11: \"at night\" -> Video -> clinic keeps advancing the booking", async () => {
    const turns = await play(["i need to book at night", "Video", "clinic"]);
    expect(turns[0]!.state.flow).toBe("booking");
    /* the shared state object is only read at the end (see the note above) */
    expect(turns[1]!.reply).toMatch(/languages/i);
    expect(turns[1]!.reply).not.toMatch(/How to book/i);
    const last = turns[turns.length - 1]!;
    expect(last.state.fields.service).toBe("on-site");
    expect(last.state.fields.setting).toBe("clinic");
    /* "clinic" is an on-site setting: it fills the slot and moves on — it must
     * never be answered with the How-to-Book article. */
    expect(last.state.flow).toBe("booking");
    expect(last.reply).not.toMatch(/How to book/i);
    expect(last.reply).toMatch(/language|interpreter/i);
  });

  it("R11: the setting question on screen resumes a booking whose state was lost", async () => {
    /* Manual QA case: the page reloaded, so the flow state was gone, but the
     * question "What do you need — an on-site, phone, or video interpreter?"
     * was still on screen and "Video" was answered with an article. */
    const deps = {
      store: new MemoryBookingStore(),
      rateLimiter: { allow: () => true },
      knowledge: (q: string, prev?: string) => {
        const a = knowledgeReply(q, prev);
        return a ? { text: a.text, debug: a.debug } : null;
      },
      handoff: async () => "TKT-LIVE",
    } as never;
    const r = await runDialog(
      {
        text: "Video",
        historyUser: ["i need to book", "Video"],
        lastAssistant: "What do you need — an on-site, phone, or video interpreter?",
        state: freshState(),
        conversationId: "60000000-0000-4000-8000-000000000002",
      } as never,
      deps,
    );
    expect(r.text).not.toMatch(/How to book/i);
    expect(r.text).toMatch(/languages/i);
    expect(r.state.flow).toBe("booking");
    expect(r.state.fields.service).toBe("video");
  });

  it("keeps the language answer out of the way of a real booking request", async () => {
    /* "book a spanish interpreter" is a booking, and must not be answered with
     * the availability paragraph instead of starting the flow */
    const turns = await play(["book a spanish interpreter"]);
    expect(turns[0]!.state.flow).toBe("booking");
    /* not the cold-start availability paragraph — the booking flow owns it */
    expect(turns[0]!.reply).not.toMatch(/^English is confirmed/i);
    expect(turns[0]!.reply).toMatch(/Spanish/i);
  });
  /* ---------------------------------------------------------------- R12 ---
   * The reviewer's list, turn by turn. Each entry is a live-chat defect that
   * was reproduced on the real machine before it was fixed. */
  it("R12: every service word answers the service question and advances the booking", async () => {
    for (const word of ["Video", "video", "clinic", "phone", "on-site", "onsite", "video call"]) {
      const turns = await play(["i need to book", word]);
      const last = turns[turns.length - 1]!;
      expect({ word, flow: last.state.flow }).toEqual({ word, flow: "booking" });
      expect({ word, service: last.state.fields.service }).toMatchObject({
        word,
        service: expect.stringMatching(/video|phone|on-site/),
      });
      expect({ word, reply: last.reply }).toMatchObject({
        word,
        reply: expect.stringMatching(/languages/i),
      });
      expect(last.reply).not.toMatch(/How to book/i);
    }
  });

  it("R12: one language in a booking asks for its partner, never assumes one", async () => {
    const turns = await play(["i need to book", "french"]);
    const ask = turns[turns.length - 1]!;
    expect(ask.state.flow).toBe("booking");
    expect(ask.state.fields.language).toBe("French");
    expect(ask.reply).toMatch(/Which other language should I pair with French/i);
    expect(ask.reply).not.toMatch(/French and Bengali/i);
    /* and a second "french" is not a partner either — the question stays */
    const twice = await play(["i need to book", "french", "french"]);
    const stillAsking = twice[twice.length - 1]!;
    expect(stillAsking.state.fields.language).toBe("French");
    expect(stillAsking.reply).toMatch(/Which other language should I pair with French/i);
    expect(stillAsking.reply).not.toMatch(/Bengali/);
  });

  it("R12: a hinged language turn is a language, inside a booking and out", async () => {
    /* cold start */
    const cold = await play(["what about spanish"]);
    expect(cold[0]!.state.fields.language).toBe("Spanish");
    expect(cold[0]!.reply).not.toMatch(/isn't in the approved material|missing term/i);

    /* "i mean i need french" — a correction frame around a REQUEST frame. It
     * used to reach the knowledge miss ("I don't have an entry for “i need
     * french” yet") and repeat the service question. */
    const inFlow = await play(["i need to book", "i mean i need french"]);
    const fixed = inFlow[inFlow.length - 1]!;
    expect(fixed.state.flow).toBe("booking");
    expect(fixed.state.fields.language).toBe("French");
    expect(fixed.reply).toMatch(/Which other language should I pair with French/i);
    expect(fixed.reply).not.toMatch(/isn't in the approved material|missing term/i);

    /* "i mean japanese" replaces the language; it does not pair with it */
    const replaced = await play(["i need french", "i mean japanese"]);
    const last = replaced[replaced.length - 1]!;
    expect(last.state.fields.language).toBe("Japanese (日本語)");
    expect(last.reply).not.toMatch(/French/);
  });

  it("R12: a language correction inside a booking replaces the half-pair", async () => {
    const turns = await play(["i need to book", "french", "i mean japanese"]);
    const last = turns[turns.length - 1]!;
    expect(last.state.flow).toBe("booking");
    expect(last.state.fields.language).toBe("Japanese");
    expect(last.reply).toMatch(/Which other language should I pair with Japanese/i);
    expect(last.reply).not.toMatch(/French and Japanese/);
    /* and the partner that arrives next completes THAT pair */
    const completed = await play(["i need to book", "french", "i mean japanese", "english"]);
    const done = completed[completed.length - 1]!;
    expect(done.state.fields.language).toBe("Japanese to English");
    expect(done.reply).not.toMatch(/French/);
  });

  it("R12: \"what about spanish\" still adds to the pair it was asked inside", async () => {
    const turns = await play(["i need to book", "french", "what about japanese"]);
    const last = turns[turns.length - 1]!;
    expect(last.state.fields.language).toBe("French to Japanese");
  });
});
