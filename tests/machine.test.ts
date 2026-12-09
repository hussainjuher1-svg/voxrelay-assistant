/**
 * Phase 3 unit tests — dialog state machine (tasks 1, 2, 4, 6, 8).
 * Deterministic: fixed `now`, injected store/handoff/limiter. No LLM.
 */
import { describe, expect, it, vi } from "vitest";
import {
  runDialog,
  freshState,
  normalizeState,
  SlidingWindowLimiter,
  type DialogDeps,
  type DialogInput,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00
const CID = "11111111-1111-4111-8111-111111111111";

type Harness = {
  deps: DialogDeps;
  /** concrete store so tests can inspect bookings (interface hides all()) */
  store: MemoryBookingStore;
  state: ReturnType<typeof freshState>;
  history: string[];
  handoffs: Array<{ reason: string; summary: string }>;
  send: (text: string) => Promise<Awaited<ReturnType<typeof runDialog>>>;
};

function harness(
  store = new MemoryBookingStore(),
  extra: Partial<DialogDeps> = {},
): Harness {
  const handoffs: Array<{ reason: string; summary: string }> = [];
  const deps: DialogDeps = {
    store,
    now: () => NOW,
    handoff: async (args) => {
      handoffs.push(args);
      return `t-${handoffs.length}`;
    },
    ...extra,
  };
  const h: Harness = {
    deps,
    store,
    state: freshState(),
    history: [],
    handoffs,
    send: async (text: string) => {
      const out = await runDialog(
        {
          text,
          historyUser: [...h.history, text],
          lastAssistant: null,
          state: h.state,
          conversationId: CID,
        },
        h.deps,
      );
      h.history.push(text);
      h.state = out.state;
      return out;
    },
  };
  return h;
}

describe("one field at a time, natural order (task 4)", () => {
  it("asks exactly one question per turn", async () => {
    const h = harness();
    const r = await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    // contact missing -> exactly one question
    expect(r.text.match(/\?/g)).toHaveLength(1);
    expect(r.text).toContain("email or phone");
    expect(r.state.fields.service).toBe("phone");
    expect(r.state.fields.language).toBe("Bengali to English");
    expect(r.state.fields.date).toBe("2026-12-07");
    expect(r.state.fields.time).toBe("15:00");
    expect(r.state.awaiting).toBe("contact");
  });

  it("asks for service first when nothing is known", async () => {
    const h = harness();
    const r = await h.send("I need an interpreter");
    expect(r.text).toContain("on-site, phone, or video");
    expect(r.text.match(/\?/g)).toHaveLength(1);
    expect(r.state.awaiting).toBe("service");
  });

  it("asks one field at a time when several are missing", async () => {
    const h = harness();
    let r = await h.send("book an interpreter");
    expect(r.state.awaiting).toBe("service");
    r = await h.send("phone");
    expect(r.state.awaiting).toBe("language");
    expect(r.text.match(/\?/g)).toHaveLength(1);
    r = await h.send("Bengali");
    expect(r.state.awaiting).toBe("date");
    r = await h.send("tomorrow");
    expect(r.state.awaiting).toBe("time");
    r = await h.send("3pm");
    expect(r.state.awaiting).toBe("contact");
  });

  it("goes straight to confirmation when the final field arrives", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes"); // duration
    await h.send("yes"); // timezone
    await h.send("skip"); // specialty
    const r = await h.send("skip"); // notes -> summary
    expect(r.text).toContain("booking summary");
    expect(r.text).toContain("Bengali");
    expect(r.text).toContain("u•••@example.com"); // Phase 3D: masked in summary
    expect(r.state.awaiting).toBe("confirm");
    expect(r.state.pendingConfirm?.date).toBe("2026-12-07");
  });
});

describe("validation (task 4)", () => {
  it("invalid email is re-asked once with the reason, then keeps state", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const bad = await h.send("user@example");
    expect(bad.text).toContain("doesn't look like an email");
    expect(bad.text).toContain("email or phone"); // the pending question, once
    expect(bad.text.match(/\?/g)).toHaveLength(1);
    expect(bad.state.fieldAttempts.email).toBe(1);
    expect(bad.state.fields.date).toBe("2026-12-07"); // state kept
    await h.send("user@example.com");
    await h.send("yes");
    await h.send("yes");
    await h.send("skip");
    const good = await h.send("skip");
    expect(good.state.awaiting).toBe("confirm");
  });

  it("Phase 3E (D.1): miss 2 offers buttons, miss 3 offers a human, and only a yes files a ticket", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example"); // miss 1 -> ask again with the example
    const again = await h.send("still-broken@example"); // miss 2 -> buttons
    expect(h.handoffs).toHaveLength(0); // never a ticket after one miss
    expect(again.text).toContain("doesn't look like an email");
    expect(again.quickReplies?.length).toBeGreaterThan(0);
    expect(again.text).toContain("email or phone"); // the ask, with buttons
    const third = await h.send("nope@example"); // miss 3 -> offer a human
    expect(h.handoffs).toHaveLength(0);
    expect(third.text).toContain("pass you to a person");
    const yes = await h.send("yes");
    expect(h.handoffs).toHaveLength(1);
    expect(h.handoffs[0]?.reason).toBe("user_requested_human");
    expect(yes.text).toContain("team");
  });

  it("Phase 3E (A.3) / R11: a language we would request is offered, and its partner is asked for", async () => {
    /* R11 changed one thing here: a single language no longer gets the
     * configured default as its partner. Spanish is on request, so the reply
     * states that and asks for the other language; the slots already given
     * (phone, tomorrow, 3pm) are kept untouched. */
    const h = harness();
    const r = await h.send("I need a Spanish phone interpreter tomorrow at 3pm");
    expect(r.text).toContain("Spanish");
    expect(r.text).toContain("I can send a request");
    expect(r.text).toMatch(/Which other language should I pair with Spanish/i);
    expect(r.state.fields.service).toBe("phone"); // other slots kept
    expect(r.state.fields.language).toBe("Spanish"); // the single language, kept
    const partner = await h.send("and English");
    expect(partner.text).toContain("Want that?");
    const yes = await h.send("yes");
    expect(yes.state.fields.languageOnRequest).toBe(true);
    expect(yes.text).toContain("email or phone"); // next field
  });

  it("past date is rejected with a reason", async () => {
    const h = harness();
    const r = await h.send("book on 2026-12-01");
    expect(r.text).toContain("past");
    expect(r.state.fields.date).toBeUndefined();
  });
});

describe("confirmation + idempotent create (task 4)", () => {
  async function toConfirm(h: Harness) {
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes"); // duration -> 1 hour
    await h.send("yes"); // timezone -> default
    await h.send("skip"); // specialty
    await h.send("skip"); // notes -> summary
  }

  it("creates exactly one booking on the first yes", async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("yes");
    expect(r.text).toContain("submitted");
    expect(r.text).toMatch(/BK-/);
    expect(h.store.all()).toHaveLength(1);
    expect(h.state.lastBookingId).toBeTruthy();
    expect(h.state.flow).toBe("none");
  });

  it("double yes -> one booking only (idempotent)", async () => {
    const h = harness();
    await toConfirm(h);
    await h.send("yes");
    const second = await h.send("yes");
    expect(h.store.all()).toHaveLength(1);
    expect(second.text).toContain(h.state.lastBookingId!);
    expect(second.text).toContain("already submitted");
  });

  it("never claims a booking without a returned id", async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("yes");
    if (r.state.lastBookingId === null) {
      expect(r.text).not.toContain("submitted");
    } else {
      expect(r.text).toContain(r.state.lastBookingId);
    }
  });

  it('summary -> "no" keeps the flow and invites a change', async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("no");
    expect(r.text).toContain("change");
    expect(h.state.awaiting).toBe("confirm");
    expect(h.store.all()).toHaveLength(0);
  });
});

describe("mid-flow commands (task 4)", () => {
  it("start over clears fields and confirms", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("start over");
    expect(r.text).toContain("Starting over");
    expect(h.state.fields).toEqual({});
    expect(h.state.flow).toBe("booking");
    expect(r.text).toContain("on-site, phone, or video");
  });

  it("cancel (bare) aborts the flow and confirms nothing was booked", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("cancel");
    expect(r.text).toContain("Nothing was booked");
    expect(h.state.flow).toBe("none");
    expect(h.store.all()).toHaveLength(0);
  });

  it("back moves to the previous question", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com"); // now at confirm
    const r = await h.send("back");
    expect(r.text).toContain("email or phone"); // back to contact
    expect(h.state.awaiting).toBe("contact");
    expect(h.state.fields.email).toBeUndefined();
  });

  it("change <field> re-asks that field", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("change the date");
    expect(r.text).toContain("date works");
    expect(h.state.fields.date).toBeUndefined();
    expect(h.state.fields.service).toBe("phone"); // other fields intact
  });

  it("continue re-asks the pending question", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("continue");
    expect(r.text).toContain("email or phone");
    expect(h.state.awaiting).toBe("contact");
  });
});

describe("availability + alternatives (task 4)", () => {
  it("offers alternatives when the slot is taken; picking one continues", async () => {
    const store = new MemoryBookingStore();
    await store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "x@y.com",
    });
    const h = harness(store);
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes");
    await h.send("yes");
    await h.send("skip");
    const busy = await h.send("skip");
    expect(busy.text).toContain("already taken");
    expect(busy.state.offeredAlternatives.length).toBeGreaterThan(0);
    expect(busy.state.awaiting).toBe("alternative");
    const picked = await h.send("3:30");
    expect(h.state.fields.time).toBe("15:30");
    expect(picked.text).toContain("booking summary");
    expect(picked.state.awaiting).toBe("confirm");
  });
});

describe("summary edits (Phase 3D change 6)", () => {
  async function toConfirm(h: Harness) {
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes"); // duration
    await h.send("yes"); // timezone
    await h.send("skip"); // specialty
    await h.send("skip"); // notes
  }

  it('"change time" at the summary re-asks the time and returns to it', async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("change time");
    expect(r.text).toContain("What time");
    expect(h.state.fields.time).toBeUndefined();
    expect(h.state.fields.date).toBe("2026-12-07"); // other fields intact
    expect(h.state.awaiting).toBe("time");
    const back = await h.send("4pm");
    expect(back.text).toContain("booking summary");
    expect(back.text).toContain("16:00");
    expect(h.state.awaiting).toBe("confirm");
  });

  it('"change language" at the summary re-asks the language pair', async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("change language");
    expect(r.text).toContain("two languages");
    expect(h.state.fields.language).toBeUndefined();
    expect(h.state.awaiting).toBe("language");
    const back = await h.send("Arabic to English");
    expect(back.text).toContain("booking summary");
    expect(h.state.fields.language).toBe("Arabic to English");
    expect(h.state.awaiting).toBe("confirm");
  });

  it('"go back" at the summary re-asks the last form field', async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("go back");
    expect(r.text).toContain("timezone");
    expect(h.state.awaiting).toBe("timezone");
    expect(h.state.fields.service).toBe("phone"); // the rest is kept
    expect(h.state.pendingConfirm).toBeNull();
  });

  it('"cancel" at the summary drops the request without booking', async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("cancel");
    expect(r.text).toContain("Nothing was booked");
    expect(h.store.all()).toHaveLength(0);
    expect(h.state.flow).toBe("none");
    expect(h.state.fields).toEqual({});
  });

  it('"start over" at the summary clears everything and asks the first field', async () => {
    const h = harness();
    await toConfirm(h);
    const r = await h.send("start over");
    expect(r.text).toContain("Starting over");
    expect(r.text).toContain("on-site, phone, or video");
    expect(h.state.fields).toEqual({});
    expect(h.state.awaiting).toBe("service");
    expect(h.store.all()).toHaveLength(0);
  });
});

describe("my booking lookup (Phase 3D change 7)", () => {
  async function seeded(h: Harness) {
    return h.store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "user@example.com",
    });
  }

  /* The CI failure that looked unreproducible, pinned at the level a person
     would describe it.

     A booking reference is generated, and its letters are also chat
     abbreviations: the expansion map rewrites the whole word "u" as "you" and
     "r" as "are", and a hyphen delimited the letter run inside
     `BK-MXF6FE8U-C`, so the reference the user typed was rewritten to
     `BK-MXF6FE8YOU-C` before it was ever parsed. The lookup then missed and the
     assistant told someone with a real booking that it could not find one.

     Whether a run failed depended on whether the generated id happened to
     contain one of those runs — 26 of 400 when it was finally reproduced. This
     test pins the clock so the generated reference is deterministic and always
     contains both "U" and "R", rather than waiting for a lucky timestamp. */
  it("finds a booking whose generated reference contains a chat abbreviation", async () => {
    /* new Date("2026-12-08T00:04:38Z").getTime().toString(36) === "MXDXT7U8" —
       chosen because the "U" is its OWN letter run, separated from the others
       by digits. That is the shape the bug needed: the expansion matches whole
       letter runs, so "MXEHRU" (one run) was never touched while "U" (alone,
       as in the CI reference BK-MXF6FE8U-C) was rewritten to "you".

       The store's id uses the REAL clock (Date.now()) while the dialog uses the
       injected `now`, so the injected clock alone cannot make the reference
       deterministic. setSystemTime pins both. */
    const risky = new Date("2026-12-08T00:04:38Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(risky);
    try {
    const h = harness(new MemoryBookingStore(), { now: () => risky });
    const b = await h.store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "user@example.com",
    });
    /* the reference really is one of the unlucky ones */
    /* the counter suffix depends on how many bookings earlier tests in this
       file created, so only the timestamp part is deterministic */
    expect(b.id).toMatch(/^BK-MXDXT7U8-\d+$/);

    await h.send("my booking");
    await h.send(b.id);
    const found = await h.send("user@example.com");
    expect(found.text, `reference ${b.id} was rewritten before lookup`).toContain(
      `Found booking ${b.id}`,
    );
    } finally {
      vi.useRealTimers();
    }
  });

  it('"my booking" -> reference -> contact -> found, masked, with next steps', async () => {
    const h = harness();
    const b = await seeded(h);
    const r1 = await h.send("my booking");
    expect(r1.text).toContain("reference");
    expect(h.state.awaiting).toBe("lookup_id");
    const r2 = await h.send(b.id);
    expect(r2.text).toContain("email or phone");
    expect(h.state.awaiting).toBe("lookup_contact");
    const r3 = await h.send("user@example.com");
    /* Report what actually happened rather than only that it did not. This
     * assertion failed on CI once while passing locally in every configuration
     * that could be reproduced here (NODE_ENV production/test, CI's own env
     * block, the whole file, the single file), and the bare `toContain` gave
     * nothing to work with. The extra context costs nothing when it passes and
     * names the difference when it does not. */
    expect(
      r3.text,
      [
        `booking id: ${b.id}`,
        `booking contact: ${b.contact}`,
        `state.awaiting: ${h.state.awaiting}`,
        `state.lookup: ${JSON.stringify(h.state.lookup)}`,
        `fieldAttempts: ${JSON.stringify(h.state.fieldAttempts)}`,
        `steps: ${JSON.stringify(h.state.lastSteps.map((s) => `${s.step}:${s.action ?? ""}`))}`,
        `store.all(): ${JSON.stringify(h.store.all().map((x) => ({ id: x.id, contact: x.contact })))}`,
      ].join("\n"),
    ).toContain(`Found booking ${b.id}`);
    expect(r3.text).toContain("u•••@example.com"); // masked
    expect(r3.text).toContain("change time");
    expect(r3.text).toContain("cancel");
    expect(r3.text).toContain("submitted"); // honest status
    expect(r3.text).not.toContain("user@example.com"); // never the full value
    expect(h.state.awaiting).toBe("lookup_change");
  });

  it("wrong contact -> re-ask once with the reason, then hand off", async () => {
    const h = harness();
    const b = await seeded(h);
    await h.send("check my booking");
    await h.send(b.id);
    const bad = await h.send("wrong@example.com");
    expect(bad.text).toContain("couldn't find");
    expect(h.state.awaiting).toBe("lookup_id");
    const again = await h.send("nope@example.com");
    expect(h.handoffs).toHaveLength(1);
    expect(h.handoffs[0]?.reason).toBe("invalid_value_repeated");
    void again;
  });

  it('"change time" at the lookup updates the stored booking', async () => {
    const h = harness();
    const b = await seeded(h);
    await h.send("my booking");
    await h.send(b.id);
    await h.send("user@example.com");
    const ask = await h.send("change time");
    expect(ask.text).toContain("What time");
    const done = await h.send("4pm");
    expect(done.text).toContain(`Updated — booking ${b.id}`);
    expect(done.text).toContain("16:00");
    expect(h.store.all()[0]?.time).toBe("16:00");
    expect(h.store.all()[0]?.status).toBe("submitted"); // unchanged status
  });

  it("cancel from the lookup jumps to the cancel confirmation", async () => {
    const h = harness();
    const b = await seeded(h);
    await h.send("my booking");
    await h.send(b.id);
    await h.send("user@example.com");
    const q = await h.send("cancel");
    expect(q.text).toContain(`Cancel booking ${b.id}`);
    expect(q.text).toContain("Reply yes or no");
    expect(h.state.awaiting).toBe("cancel_confirm");
    const done = await h.send("yes");
    expect(done.text).toContain("has been cancelled");
    expect(h.store.all()[0]?.status).toBe("cancelled");
    expect(h.state.flow).toBe("none");
  });

  it("after submit, the reply points at \"my booking\" for check/change/cancel", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes");
    await h.send("yes");
    await h.send("skip");
    await h.send("skip");
    const r = await h.send("yes");
    expect(r.text).toMatch(/submitted \(reference BK-/);
    expect(r.text).toContain('ask "my booking"');
    expect(r.text).toContain("check it, change it, or cancel it");
    expect(h.store.all()).toHaveLength(1);
  });
});

describe("cancel flow (task 4/5)", () => {
  it("asks id then contact, confirms, cancels", async () => {
    const store = new MemoryBookingStore();
    const b = await store.create({
      service: "video",
      language: "Arabic",
      date: "2026-12-09",
      time: "11:00",
      contact: "user@example.com",
    });
    const h = harness(store);
    const a = await h.send("cancel my booking");
    expect(a.text).toContain("booking id");
    const idr = await h.send(b.id);
    expect(idr.text).toContain("contact");
    const cr = await h.send("user@example.com");
    expect(cr.text).toContain(b.id);
    expect(cr.text).toContain("Reply yes or no");
    const done = await h.send("yes");
    expect(done.text).toContain("cancelled");
    expect(store.all()[0]?.status).toBe("cancelled");
    expect(h.state.flow).toBe("none");
  });

  it("wrong contact is retried once, then handed off", async () => {
    const store = new MemoryBookingStore();
    await store.create({
      service: "video",
      language: "Arabic",
      date: "2026-12-09",
      time: "11:00",
      contact: "real@x.com",
    });
    const h = harness(store);
    await h.send("cancel my booking");
    await h.send("BK-FAKE-1");
    await h.send("wrong@x.com");
    expect(h.state.awaiting).toBe("cancel_id"); // retry from the top
    await h.send("BK-FAKE-1");
    await h.send("wrong@x.com");
    expect(h.handoffs).toHaveLength(1);
    expect(h.handoffs[0]?.reason).toBe("lookup_failed_repeated");
  });
});

describe("edge inputs (Phase 3D change 10)", () => {
  it("date more than a year away is rejected with a reason", async () => {
    const h = harness();
    const r = await h.send(
      "book a Bengali phone interpreter on 2027-12-20 at 3pm user@example.com",
    );
    expect(r.text).toContain("more than a year away");
    expect(r.text.match(/\?/g)?.length).toBe(1); // one question
    expect(h.state.fields.date).toBeUndefined();
  });

  it("afternoon with no clock time re-asks for the time", async () => {
    const h = harness();
    const r = await h.send("book a Bengali phone interpreter tomorrow afternoon");
    expect(h.state.fields.date).toBe("2026-12-07");
    expect(r.text).toContain("What time");
    expect(h.state.awaiting).toBe("time");
  });

  it("everything in one message: straight to the first unanswered field", async () => {
    const h = harness();
    const r = await h.send(
      "book a Bengali phone interpreter tomorrow at 3pm user@example.com",
    );
    expect(h.state.fields.service).toBe("phone");
    expect(h.state.fields.language).toBe("Bengali to English");
    expect(h.state.fields.date).toBe("2026-12-07");
    expect(h.state.fields.time).toBe("15:00");
    expect(h.state.fields.email).toBe("user@example.com");
    expect(r.text).toContain("how long"); // duration is next
    expect(h.state.awaiting).toBe("duration");
  });

  it("cancelling mid-flow stops cleanly without booking", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("never mind");
    expect(r.text).toContain("Nothing was booked");
    expect(h.state.flow).toBe("none");
    expect(h.store.all()).toHaveLength(0);
  });

  it("past date is rejected (regression guard)", async () => {
    const h = harness();
    const r = await h.send("book on 2026-12-01");
    expect(r.text).toContain("past");
    expect(h.state.fields.date).toBeUndefined();
  });

  it("invalid phone is asked once with a reason + example, then hands off", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const bad = await h.send("call me on 12345");
    expect(bad.text).toContain("valid phone");
    expect(bad.text).toContain("01712345678"); // config example
    const again = await h.send("call me on 99999");
    expect(h.handoffs).toHaveLength(0); // Phase 3E (D.1): no ticket on miss 2
    expect(again.text).toContain("valid phone");
    const third = await h.send("call me on 88888");
    expect(third.text).toContain("pass you to a person");
    expect(h.handoffs).toHaveLength(0);
  });

  it("someone we cannot arrange is named, with the confirmed list offered", async () => {
    const h = harness();
    const r = await h.send("I need a Klingon phone interpreter tomorrow at 3pm");
    expect(r.text).toContain("Klingon");
    expect(r.text).toContain("English, Bengali and Arabic");
    expect(h.state.fields.language).toBeUndefined();
  });

  it("double yes after the summary creates exactly one booking", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes");
    await h.send("yes");
    await h.send("skip");
    await h.send("skip");
    await h.send("yes");
    const second = await h.send("yes");
    expect(h.store.all()).toHaveLength(1);
    expect(second.text).toContain("already submitted");
  });

  it("refresh mid-flow resumes at the same question", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    expect(h.state.awaiting).toBe("contact");
    const wire = JSON.parse(JSON.stringify(h.state));
    h.state = normalizeState(wire);
    const r = await h.send("user@example.com");
    expect(r.text).toContain("how long"); // picked up at duration
    expect(h.state.fields.date).toBe("2026-12-07");
  });
});

describe("thanks tone (Phase 3D change 9)", () => {
  it('casual "thank you" -> warm variant with no unprompted question', async () => {
    const h = harness();
    const r = await h.send("thanks");
    expect(r.text).not.toContain("?");
    expect(r.text).toMatch(/welcome|happy to help|glad|anytime|here for/i);
  });

  it("a second thanks still answers warmly (variant rotation)", async () => {
    const h = harness();
    await h.send("thanks");
    const r = await h.send("thank you");
    expect(r.text).not.toContain("?");
    expect(r.text).toMatch(/welcome|happy to help|glad|anytime|here for/i);
  });
});

describe("off-topic + frustration (tasks 4/6)", () => {
  it("answers off-topic then returns to the pending question", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("what time is it");
    // Phase 3D (change 8): plain pending question, never bracketed
    expect(r.text).toContain("email or phone");
    expect(r.text).not.toContain("(Back to");
    expect(r.text.match(/\?/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(h.state.flow).toBe("booking");
    expect(h.state.fields.date).toBe("2026-12-07"); // state intact
  });

  it("mid-flow interruption answers in one sentence, then the pending question", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("what are your current rates?");
    expect(r.text).toContain("Source:");
    expect(r.text).toContain("email or phone");
    expect(r.text).not.toContain("(Back to");
    // one sentence before the Source line
    const body = r.text.split("\n\nSource:")[0]!;
    expect(body.trim().split(/(?<=[.!?])\s/).length).toBeLessThanOrEqual(1);
    expect(h.state.flow).toBe("booking");
  });

  it("insult mid-booking: acknowledges, keeps state, offers continue/human", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await h.send("you are dumb");
    expect(h.state.flow).toBe("booking");
    expect(h.state.fields.time).toBe("15:00");
    expect(r.text).toMatch(/continue/);
    expect(r.text).toMatch(/Talk to a human/);
    expect(h.handoffs).toHaveLength(0); // first frustration -> no handoff yet
    expect(h.state.frustrationCount).toBe(1);
  });

  it("2 frustrations in a row -> handoff with a summary", async () => {
    const h = harness();
    await h.send("you are dumb");
    const r = await h.send("you are stupid");
    expect(h.handoffs).toHaveLength(1);
    expect(h.handoffs[0]?.reason).toBe("user_frustrated");
    expect(h.handoffs[0]?.summary).toContain("flow=");
    expect(r.text).toMatch(/human/);
  });

  it("3 consecutive unrecognized messages -> handoff (Phase 3C threshold)", async () => {
    const h = harness();
    await h.send("blarghzoop");
    await h.send("qwertyuiop");
    const r = await h.send("zxcvbnm"); // 3 unknowns -> handoff
    expect(h.handoffs).toHaveLength(1);
    expect(h.handoffs[0]?.reason).toBe("repeated_unrecognized_messages");
    expect(r.text).toMatch(/team|human/);
    expect(r.text).not.toContain("blarghzoop");
  });
});

describe("step cap + tool failures (tasks 1/9)", () => {
  it("stops at 6 steps and hands off on a loop-prone input", async () => {
    const h = harness(new MemoryBookingStore(), {
      injectResults: { search_knowledge: { ok: true, data: { continue: true } } },
    });
    const r = await h.send("asdfghloop");
    expect(r.debug.iterations).toBe(6);
    expect(h.handoffs[0]?.reason).toBe("step_cap_reached");
    expect(r.text).toMatch(/circles|stuck/);
    const capStep = r.steps.find((s) => s.action === "step_cap");
    expect(capStep).toBeTruthy();
  });

  it("search_knowledge throws -> retry once, then an honest miss and NO ticket", async () => {
    /* CHANGED DELIBERATELY (Zone 2/3 openness). This used to assert one
     * `tool_failed` handoff. But `search_knowledge` is a READ: when it fails,
     * nothing is at risk and nobody needs to reconcile anything — yet the old
     * branch filed a real ticket and told the user "I've passed this to the
     * team" for a question no human had been asked to answer. A failed read now
     * degrades to the same honest abstain a miss gets, which the model may then
     * improve on. The retry ONCE behaviour is unchanged and still asserted. */
    const h = harness(new MemoryBookingStore(), {
      toolFailures: { search_knowledge: "always" },
    });
    const r = await h.send("what is interpreting");
    expect(h.handoffs, "a failed read must not file a ticket").toHaveLength(0);
    expect(r.text).toMatch(/don't have|approved material|isn't in/i);
    expect(r.text).not.toContain("simulated failure");
    expect(r.text).not.toContain("Error");
    expect(r.text).not.toMatch(/passed this to the team/i);
    // both attempts were logged before it gave up
    const execs = r.steps.filter((s) => s.step === "execute" && s.tool === "search_knowledge");
    expect(execs.length).toBeGreaterThanOrEqual(2);
  });

  it("a Zone 1 tool that fails STILL files a ticket (the write is at risk)", async () => {
    /* The other half of the rule: an appointment that may or may not have been
     * written is exactly what the team is for, and staying quiet would leave
     * someone believing they are booked. */
    const h = harness(new MemoryBookingStore(), {
      toolFailures: { create_booking: "always" },
    });
    for (const t of ["book an interpreter", "Spanish", "tomorrow at 2pm", "video", "yes", "Rahim", "01712345678", "yes", "yes", "yes", "yes", "yes"]) {
      await h.send(t);
    }
    expect(h.handoffs.length, "a failed write must reach a human").toBeGreaterThanOrEqual(1);
    expect(h.handoffs[0]?.reason).toBe("tool_failed");
  });

  it("a tool that fails once succeeds on retry (retry-once)", async () => {
    const store = new MemoryBookingStore();
    await store.create({
      service: "phone",
      language: "Bengali",
      date: "2026-12-07",
      time: "15:00",
      contact: "x@y.com",
    });
    const h = harness(store, {
      toolFailures: { check_availability: "once" },
    });
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes");
    await h.send("yes");
    await h.send("skip");
    const r = await h.send("skip");
    expect(r.text).toContain("already taken"); // succeeded on 2nd attempt
    expect(h.handoffs).toHaveLength(0);
    const execs = r.steps.filter((s) => s.step === "execute" && s.tool === "check_availability");
    expect(execs.some((e) => e.success === false)).toBe(true);
    expect(execs.some((e) => e.success === true)).toBe(true);
  });
});

describe("step logging (task 1) + debug (task 8)", () => {
  it("logs normalize, intent, state, choose, and build with durations", async () => {
    const h = harness();
    const r = await h.send("hello there");
    const names = r.steps.map((s) => s.step);
    expect(names).toContain("normalize");
    expect(names).toContain("detect_intent");
    expect(names).toContain("update_session_state");
    expect(names).toContain("choose_action");
    expect(names).toContain("build_reply");
    for (const s of r.steps) {
      expect(typeof s.durationMs).toBe("number");
      expect(typeof s.success).toBe("boolean");
    }
    const det = r.steps.find((s) => s.step === "detect_intent");
    expect(det?.intent).toBeTruthy();
    // steps are persisted on the state for the debug endpoint
    expect(r.state.lastSteps.length).toBe(r.steps.length);
    expect(r.state.lastReply).toBe(r.text);
  });

  it("tool steps record the tool name", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("user@example.com");
    await h.send("yes");
    await h.send("yes");
    await h.send("skip");
    const r = await h.send("skip");
    const exec = r.steps.find((s) => s.step === "execute");
    expect(exec?.tool).toBe("check_availability");
    expect(exec?.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("session persistence + refresh (task 2 / acceptance 10)", () => {
  it("state round-trips through JSON (topicTrail survives a page refresh)", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    // simulate save -> serialize -> reload
    const wire = JSON.parse(JSON.stringify(h.state));
    h.state = normalizeState(wire);
    expect(h.state.fields.time).toBe("15:00");
    expect(h.state.flow).toBe("booking");
    expect(h.state.awaiting).toBe("contact");
    await h.send("user@example.com");
    await h.send("yes");
    await h.send("yes");
    await h.send("skip");
    const r = await h.send("skip");
    expect(r.text).toContain("booking summary");
  });

  it("normalizeState repairs arrays/corrupt values to a fresh state", () => {
    expect(normalizeState([]).flow).toBe("none");
    expect(normalizeState(null).flow).toBe("none");
    expect(normalizeState({ version: 99 }).flow).toBe("none");
    expect(normalizeState({ version: 1, flow: "booking", fields: { service: "phone" } }).fields.service).toBe("phone");
  });

  it("handoff keeps an in-progress flow for the human", async () => {
    const h = harness();
    await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    await h.send("blarghzoop");
    await h.send("qwertyuiop");
    const r = await h.send("zxcvbnm"); // 3 unknowns (Phase 3C threshold) -> handoff
    expect(h.handoffs).toHaveLength(1);
    expect(h.state.flow).toBe("booking");
    expect(h.state.fields.date).toBe("2026-12-07");
    expect(r.text).toMatch(/human|team/);
  });
});

describe("rate limit (task 7)", () => {
  it("SlidingWindowLimiter allows up to the limit inside the window", () => {
    const l = new SlidingWindowLimiter();
    const t = 1_000_000;
    expect(l.allow("k", 3, 60_000, t)).toBe(true);
    expect(l.allow("k", 3, 60_000, t + 1)).toBe(true);
    expect(l.allow("k", 3, 60_000, t + 2)).toBe(true);
    expect(l.allow("k", 3, 60_000, t + 3)).toBe(false);
    // different key unaffected
    expect(l.allow("other", 3, 60_000, t + 3)).toBe(true);
    // window slides
    expect(l.allow("k", 3, 60_000, t + 61_000)).toBe(true);
  });

  it("a blocked session gets a polite pause message and no flow work", async () => {
    const limiter = new SlidingWindowLimiter();
    const h = harness(new MemoryBookingStore(), { rateLimiter: limiter });
    // exhaust the session budget (30/min default)
    for (let i = 0; i < 31; i++) {
      limiter.allow(`session:${CID}`, 30, 60_000, Date.now() + i);
    }
    const r = await h.send("book a Bengali phone interpreter tomorrow at 3pm");
    expect(r.debug.rateLimited).toBe(true);
    expect(r.text).toContain("pause");
    expect(r.state.flow).toBe("none");
    expect(r.state.fields).toEqual({});
  });
});

describe("knowledge offer path (acceptance 1)", () => {
  it('"how to book" answers from knowledge and offers to start a booking', async () => {
    const h = harness();
    const r = await h.send("how to book");
    expect(r.text).toContain("Source:");
    expect(r.text).toContain("Want me to start a booking");
    expect(h.state.knowledgeOffer).toBe(true);
    expect(r.debug.retrieval?.tier).toBe("high");
    const yes = await h.send("yes please");
    expect(h.state.flow).toBe("booking");
    expect(yes.text).toContain("on-site, phone, or video");
  });
});

describe("back to input", () => {
  it("exposes runDialog outcome shape for the provider", async () => {
    const h = harness();
    const r = await h.send("hello");
    expect(r.debug.intent).toBeTruthy();
    expect(r.debug.confidence).toBeGreaterThanOrEqual(0);
    expect(r.debug.iterations).toBeGreaterThanOrEqual(1);
    expect(r.debug.rateLimited).toBe(false);
    expect(r.state.version).toBe(1);
  });
});
