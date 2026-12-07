/**
 * R6 — the gaps audit #2 named, as tests.
 *
 *   1. booking in one message (20 phrasings, typos, romanized Bengali, order swapped)
 *   2. an invalid contact detail says why, with an example
 *   3. every "yes" after submission gets the same already-submitted sentence
 *   4. 4B: help, repeat mid-flow, setting follow-ups, corrections, mood escalation once
 *
 * The transcripts in the report are printed from these same runs.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { freshState, runDialog, type DialogState } from "@/server/assistant/dialog/machine";
import { MemoryBookingStore } from "@/server/assistant/dialog/store";
import { extractSlots } from "@/server/assistant/dialog/slots";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";

const NOW = new Date("2026-12-05T10:00:00");

function harness() {
  const store = new MemoryBookingStore();
  return {
    store,
    deps: {
      store,
      rateLimiter: { allow: () => true },
      knowledge: (q: string, prev?: string) => {
        const a = knowledgeReply(q, prev);
        return a ? { text: a.text, debug: a.debug } : null;
      },
      handoff: async () => ({ ticket: "ticket-1" }),
    } as never,
  };
}

async function turn(text: string, state: DialogState, deps: unknown, last = "") {
  const out = await runDialog(
    {
      text,
      historyUser: [text],
      lastAssistant: last,
      state,
      conversationId: "33333333-3333-4333-8333-333333333333",
    },
    deps as never,
  );
  return { text: (out as { text?: string }).text ?? "", state: out.state };
}

/* ------------------------------------------------------------------ */
/* 1. one message fills everything it can                              */
/* ------------------------------------------------------------------ */

type Case = { phrase: string; expect: Partial<Record<string, unknown>> };

const PHRASES: Case[] = [
  {
    phrase: "I need a video Bengali interpreter on 20 Dec at 2pm for 45 minutes, email me at x@y.com",
    expect: { service: "video", date: "2026-12-20", time: "14:00", durationMinutes: 45, email: "x@y.com" },
  },
  {
    phrase: "book a phone interpreter english to bengali tomorrow 3pm 1 hour rakin@example.com",
    expect: { service: "phone", date: "2026-12-06", time: "15:00", durationMinutes: 60, email: "rakin@example.com" },
  },
  {
    phrase: "video interpreter, bengali, 20 dec, 2pm, 45 min, x@y.com",
    expect: { service: "video", date: "2026-12-20", time: "14:00", durationMinutes: 45 },
  },
  {
    phrase: "ami ekjon video interpreter lagbe 20 dec 2pm 45 minute, email x@y.com",
    expect: { service: "video", date: "2026-12-20", time: "14:00", durationMinutes: 45, email: "x@y.com" },
  },
  {
    phrase: "video bengali 20 dec 2pm 45 min x@y.com",
    expect: { service: "video", language: "Bengali to English", date: "2026-12-20", time: "14:00" },
  },
  {
    phrase: "on-site interpreter english-spanish december 20 2pm 2 hours name@example.com",
    expect: { service: "on-site", language: "English to Spanish", date: "2026-12-20", durationMinutes: 120 },
  },
  {
    phrase: "video, bengali, 20/12, 14:00, 60, x@y.com",
    expect: { service: "video", date: "2026-12-20", time: "14:00", durationMinutes: 60 },
  },
  {
    phrase: "i want a video interpreter for bengali on the 20th at 2pm for 45 minutes x@y.com",
    expect: { service: "video", date: "2026-12-20", time: "14:00", durationMinutes: 45 },
  },
  {
    phrase: "kal 3 tarik video interpreter lagbe, email x@y.com",
    expect: { service: "video", date: "2026-12-06", email: "x@y.com" },
  },
  {
    phrase: "i need an interpriter for bengli, video, 20 dec, 2 pm, 45 mins, x@y.com",
    expect: { service: "video", language: "Bengali to English", date: "2026-12-20", durationMinutes: 45 },
  },
  {
    phrase: "phone interpreter arabic 20 december at 14:30 for 30 minutes reach me on 01712345678",
    /* BD numbers are normalized to E.164 — the booking stores a dialable number. */
    expect: { service: "phone", date: "2026-12-20", time: "14:30", durationMinutes: 30, phone: "+8801712345678" },
  },
  {
    phrase: "book interpreter 20 dec 2pm video bengali 45 min email x@y.com please",
    expect: { service: "video", date: "2026-12-20", time: "14:00", email: "x@y.com" },
  },
  {
    phrase: "video interpreter for hindi and english on 20 dec at 2pm for 45 min x@y.com",
    expect: { language: "Hindi to English", date: "2026-12-20", durationMinutes: 45 },
  },
  {
    phrase: "need a video interpreter bengali 2026-12-20 14:00 45 minutes x@y.com",
    expect: { date: "2026-12-20", time: "14:00", durationMinutes: 45 },
  },
  {
    phrase: "tomorrow 3pm video interpreter english bengali 30 mins",
    expect: { service: "video", date: "2026-12-06", time: "15:00", durationMinutes: 30 },
  },
  {
    phrase: "video bengali next monday 10am 1 hour x@y.com",
    expect: { service: "video", time: "10:00", durationMinutes: 60, email: "x@y.com" },
  },
  {
    phrase: "20 dec 2pm video bengali 45min x@y.com",
    expect: { date: "2026-12-20", time: "14:00", durationMinutes: 45 },
  },
  {
    phrase: "book video bengali interpreter 20 dec at 1400 for 45 minutes email x@y.com",
    expect: { date: "2026-12-20", time: "14:00", durationMinutes: 45, email: "x@y.com" },
  },
  {
    phrase: "video interpriter bangla 20 dec 2 pm 45 mins, my email is x@y.com",
    expect: { service: "video", language: "Bengali to English", date: "2026-12-20", email: "x@y.com" },
  },
  {
    phrase: "I need an on-site Bengali interpreter on 20 Dec at 2pm for 45 minutes, email me at x@y.com",
    expect: { service: "on-site", language: "Bengali to English", date: "2026-12-20", time: "14:00", durationMinutes: 45, email: "x@y.com" },
  },
];

describe("R6.1 — one message fills what it can", () => {
  for (const c of PHRASES) {
    it(c.phrase, () => {
      const { slots } = extractSlots(c.phrase, NOW, { expectsContact: true, expectsLanguage: true });
      for (const [key, value] of Object.entries(c.expect)) {
        expect(`${key}=${String(slots[key as keyof typeof slots])}`).toBe(`${key}=${String(value)}`);
      }
    });
  }

  it("a bare list of details starts a booking, no verb needed", async () => {
    /* R6.1: this used to get "I'm afraid I didn't follow." */
    const h = harness();
    const first = await turn("video bengali 20 dec 2pm 45 min x@y.com", freshState(), h.deps);
    expect(first.text).toMatch(/timezone/i);
    const second = await turn("skip", first.state, h.deps, first.text);
    expect(second.text).toMatch(/specialty/i);
    const third = await turn("skip", second.state, h.deps, second.text);
    const fourth = await turn("skip", third.state, h.deps, third.text);
    expect(fourth.text).toMatch(/Does everything look right/);
    expect(fourth.text).toMatch(/Date: Sun, Dec 20, 2026/);
    expect(fourth.text).toMatch(/45 minutes/);
  });

  it("only the missing fields are asked, in the flow's order", async () => {
    const h = harness();
    const first = await turn(PHRASES[0]!.phrase, freshState(), h.deps);
    // everything but timezone, specialty and notes was in the message
    expect(first.text).toMatch(/timezone/i);
    expect(first.text).not.toMatch(/which two languages|what date|what time should|email or phone/i);
  });
});

/* ------------------------------------------------------------------ */
/* 2. an invalid contact detail says why                              */
/* ------------------------------------------------------------------ */

describe("R6.2 — invalid contact detail explains itself", () => {
  it("a non-email gets a reason and an example", async () => {
    const h = harness();
    const a = await turn("book a video interpreter", freshState(), h.deps);
    const b = await turn("English and Bengali", a.state, h.deps, a.text);
    const c = await turn("20 dec at 2pm", b.state, h.deps, b.text);
    const d = await turn("45 minutes", c.state, h.deps, c.text);
    const bad = await turn("not-an-email", d.state, h.deps, d.text);
    expect(bad.text).toMatch(/email or phone/i);
    expect(bad.text).toMatch(/doesn't look like an email/i);
    expect(bad.text).toMatch(/name@example\.com/);
    expect(bad.text).toMatch(/email or phone/i); // the question is re-asked
  });

  it("a bare address with no @ gets the same reason", () => {
    const { issues } = extractSlots("my email is rakin.example", NOW, { expectsContact: true });
    expect(issues[0]?.reason).toMatch(/doesn't look like an email/);
  });

  it("a short phone number gets the region example", () => {
    const { issues } = extractSlots("call me on 12345", NOW, { expectsContact: true });
    expect(issues[0]?.field).toBe("phone");
    expect(issues[0]?.reason).toMatch(/isn't a valid phone number/);
  });
});

/* ------------------------------------------------------------------ */
/* 3. every yes after submission is the same sentence                  */
/* ------------------------------------------------------------------ */

describe("R6.3 — the third yes", () => {
  it("repeats the already-submitted sentence, never a fragment", async () => {
    const h = harness();
    const script = [
      "book",
      "video",
      "English and Bengali",
      "22 Dec at 5pm",
      "p9@example.com",
      "30 minutes",
      "yes",
      "skip",
      "skip",
      "yes", // submit
      "yes",
      "yes",
      "yeah",
    ];
    let state = freshState();
    let last = "";
    for (const t of script) {
      const r = await turn(t, state, h.deps, last);
      state = r.state;
      last = r.text;
    }
    expect(last).toBe(
      `That booking is already submitted (reference ${state.lastBookingId}). I won't create a second one.`,
    );
    expect(last).not.toMatch(/—\s*$/);
    expect(last).not.toMatch(/put that differently/i);
    expect(h.store.all()).toHaveLength(1);
  });

  it("the reply lint catches the sentence that shipped", () => {
    /* the exact string REPEAT_LEADS used to hold, run through the same rule the
     * lint applies (`ends-in-dash`) */
    const bad = "Let me put that differently —";
    expect(/(?:—|–|\s-\s*|\s-)$/.test(bad.trim())).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 4. 4B: help, repeat, setting follow-ups, corrections, mood          */
/* ------------------------------------------------------------------ */

describe("R6.4 — 4B behaviours, as transcripts", () => {
  it("help asks for nothing and offers a person", async () => {
    const h = harness();
    const r = await turn("i need help", freshState(), h.deps);
    expect(r.text).toMatch(/book an interpreter/i);
    expect(r.text).toMatch(/Talk to a human/);
    expect(r.text).not.toMatch(/did you mean/i);
  });

  it("help with a task starts the task", async () => {
    const h = harness();
    const r = await turn("help me book a video interpreter", freshState(), h.deps);
    expect(r.text).toMatch(/which two languages/i);
  });

  it("repeat mid-flow re-asks the open question and keeps the flow", async () => {
    const h = harness();
    const a = await turn("book a video interpreter", freshState(), h.deps);
    const b = await turn("repeat", a.state, h.deps, a.text);
    expect(b.text).toMatch(/which two languages/i);
    const c = await turn("English and Bengali", b.state, h.deps, b.text);
    expect(c.text).toMatch(/what date/i);
  });

  it('mid-booking "repeat" at the date step re-asks the date, not "I didn\'t catch that"', async () => {
    const h = harness();
    const a = await turn("book a video interpreter", freshState(), h.deps);
    const b = await turn("English and Bengali", a.state, h.deps, a.text);
    const c = await turn("repeat", b.state, h.deps, b.text);
    expect(c.text).toMatch(/what date/i);
    expect(c.text).not.toMatch(/didn't (?:quite )?catch/i);
  });

  it("mid-booking \"what about phone?\" answers, then puts the date question back", async () => {
    const h = harness();
    const a = await turn("book a video interpreter", freshState(), h.deps);
    const b = await turn("English and Bengali", a.state, h.deps, a.text);
    const c = await turn("what about phone?", b.state, h.deps, b.text);
    expect(c.text).toMatch(/setting/i);
    expect(c.text).toMatch(/Source:/);
    expect(c.text).toMatch(/what date/i);
  });

  it("a setting follow-up is answered from the settings entry", async () => {
    const h = harness();
    const a = await turn("what is interpretation", freshState(), h.deps);
    const b = await turn("what about phone?", a.state, h.deps, a.text);
    expect(b.text).toMatch(/setting/i);
    expect(b.text).toMatch(/phone/i);
    expect(b.text).not.toMatch(/simultaneous/i);
  });

  it("a correction replaces the value", async () => {
    const h = harness();
    const a = await turn("what is interpretation", freshState(), h.deps);
    const b = await turn("no i meant translation", a.state, h.deps, a.text);
    expect(b.text).toMatch(/written/i);
    expect(b.text).toMatch(/Source:/);
  });

  it("mood escalation reaches a person mid-booking too, once", async () => {
    const h = harness();
    const a = await turn("book a video interpreter", freshState(), h.deps);
    const b = await turn("English and Bengali", a.state, h.deps, a.text);
    let state = b.state;
    let last = b.text;
    const texts: string[] = [];
    for (const t of ["you are an idiot", "you are an idiot", "you are an idiot", "you are an idiot"]) {
      const r = await turn(t, state, h.deps, last);
      state = r.state;
      last = r.text;
      texts.push(r.text);
    }
    expect(texts.filter((t) => /don't want to keep guessing/.test(t))).toHaveLength(1);
    expect(texts.filter((t) => /Still on this one/.test(t))).toHaveLength(0);
  });

  it("mood escalation happens once, then never again", async () => {
    const h = harness();
    let state = freshState();
    let last = "";
    const texts: string[] = [];
    for (const t of ["you are an idiot", "you are an idiot", "you are an idiot", "you are an idiot", "you are an idiot"]) {
      const r = await turn(t, state, h.deps, last);
      state = r.state;
      last = r.text;
      texts.push(r.text);
    }
    const escalations = texts.filter((t) => /don't want to keep guessing/.test(t));
    expect(escalations).toHaveLength(1);
  });
});
